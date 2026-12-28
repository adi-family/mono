# Changelog

What changed in each release of adi, written for the person who will read it — not for a
release script.

**This file is the release notes.** At tag time `scripts/changelog.sh <version>` lifts a
version's section out of here and it becomes three things: the `notes` field of the published
`manifest.json`, the body of the GitHub release, and the *What's new* the control panel shows
before it installs anything (`docs/adi-update.md`). A version with no section here does not
ship — the release workflow stops rather than publish a placeholder.

So write the entry when the work lands, and write it for someone who is about to decide
whether to restart their machine for it. Say what is different now, not which files moved.
Internal refactors, comment passes and CI plumbing belong in the git log, which keeps them
perfectly well already.

Keep `## Unreleased` at the top; cutting a release renames it to `## <version> — <date>`
(ISO date, an em dash) and opens a fresh empty one. The version heading is the only line the
extraction script cares about.

## Unreleased

### Fixed

- **An agent run parked on a polling await no longer sits `waiting` forever if nothing is ever going to wake it**: `agents stop --run-id` on such a run now reconciles it to a terminal state instead of only answering "wasn't running", and a run whose own await has sat overdue far longer than a healthy scheduler would ever leave it is now declared dead automatically, so a parent's own wait on `adi.agents.run.finished` resolves instead of hanging forever (ADI-55). `agents runs` also now shows what a `waiting` row is actually waiting on, and whether the await scheduler itself has gone quiet.

## 1.75.0 — 2026-12-28

### Added

- **Confirmed sibling accounts with two-machine confirmation**: link sibling user accounts across paired fleet machines with two-machine confirmation (**Settings → Users → Siblings** and `adi-mono mesh`), plus a global confirmation popup for incoming sibling requests in the control panel and AdiFleet iOS/macOS apps.
- **Agent emoji reactions on messages**: agents can react to messages in chats and custom chat rooms with live reaction updates over WebSocket and GraphQL.
- **Live progress status for agent runs**: agents can publish short real-time progress phrases (`adi-mono sessions self status "<phrase>"`) shown directly in the collapsed actions header, with default prompt guidance included for every agent.
- **AdiFleet iOS & macOS (`1.1.0`) desktop parity**: redesigned Fleet control panel with ACL-gated QR pairing, desktop-parity Chats (agent cards with bundled preset avatars, pinned chats, rooms, people, chat folders, swipe-to-pin), Telegram-style chat bubbles with timestamps and image uploads, native SVG/raster dashboard app icons with drag-to-reorder and app folders, and GraphQL-only API migration.

### Changed

- **Single collapsed actions group in chats**: timeline events now compact into one collapsed actions group by default for cleaner chat transcripts.

### Fixed

- **`knowledge edit`, `tasks edit`, and `awaits update` refuse to no-op silently**: calling any of them without naming a single field to change used to succeed and print as if something had been updated; it is now refused with an error naming the flags available (ADI-56).
- **AdiFleet iOS & macOS layout and API polish**: removed the phantom top gap above lists, tinted pull-to-refresh spinners, fixed compact SVG arc flag parsing, gated `/api/system`, `/api/mesh`, and Files behind `/api/acl/me` with `/api/health` probing, filtered Chats and Awaits to sessions started by you by default, and refined Tasks and Knowledge toolbars.

## 1.74.0 — 2026-12-27

### Added

- **Customizable GIFs & emoji shortcode autocomplete in chats**: search and send customizable GIFs in chats (with a full disable option and inline Reset/Customize controls), and type Telegram-style `:shortcode:` completions directly in the message composer.
- **Area capture mode & creating tasks from ADI Capture**: capture any rectangular region of a webpage with first-class area capture mode in the capture overlay and browser extensions, and create ADI tasks straight from a capture with retained task attachments.
- **Multi-machine selection on Tasks and Knowledge pages**: view and work across multiple machines at once on the Tasks and Knowledge pages.
- **Live running-agent indicator on task board cards**: task board cards now show a live indicator when an agent is actively working on them.

### Improved

- **Code search shows definitions instead of imports**: `adi-mono indexer search` leaves import and use statements out of its results (`--include-imports` brings them back), and `adi-mono indexer symbols` lists the place that defines a name before the files that import it.
- **Streamlined Chats sidebar, Recent threads pagination, and simpler topbar**: renamed Active threads to **Recent threads** with SQL keyset delta pagination, visually distinguished chat threads from agents, renamed chat starring to **pinning**, moved the sidebar resize handle to the right, and consolidated chat header actions into an options menu.

### Fixed

- **Session isolation, unread counts, and chat filters**: isolated per-peer human sessions by `@machine` across filters, unread counts, and the sidebar; excluded hidden, machine-launched, and unpinned runs from unread counts; and ensured pending questions respect active chat filters.
- **Chat message previews, titles, and layout polish**: stripped Markdown formatting from chat message previews, cleaned `[[adi:...]]` tokens from conversation titles, stopped reply highlighting from tinting the entire message row, kept the sidebar scrollbar clear of row hover controls, centered circular thread avatars, and omitted `adi-mono` CLI hints for panel-internal service actions.

## 1.73.0 — 2026-12-26

### Added

- **Emoji reactions on custom chat messages**: toggle quick reactions or search the full emoji catalog on any message in custom chats (`POST /api/custom-chats/message/react`), with live reaction counts, participant attribution, ACL routing, and refined reply quotes.

### Improved

- **Keyboard focus, tab order, and media picker scrolling**: added shared focus trapping and restoration across modals, drawers, context menus, and popovers (Command Palette, Find Agent, Notifications Inbox, Chat Folders, Timeline Task drawer, Conversation Tools drawer, avatar/reaction pickers), refined logical tab order in the sidebar and chat views, and improved scrolling inside the emoji and sticker media picker.

### Fixed

- **Unread read-state recovery after node upgrades & personal chat polish**: timed retry backoff lets nodes upgraded mid-session automatically recover unread read tracking without reloading, and polished personal/DM chat display and unread counts in the sidebar and chat headers.

## 1.72.0 — 2026-12-25

### Added

- **Unread message counts in chats**: track unread messages across custom chat rooms, agent conversations, pinned chats, folder tabs, and the navigation sidebar, with per-chat read state synced over `/api/ws` and context-menu **Mark as read** actions.
- **ADI Capture element screenshot overlay & browser extensions**: press `⇧⌘E` (or **View → Capture Element…** / Command Palette `⌘K`) in `ADI.app` or the Control Panel to highlight any DOM element (or `Shift+Drag` a region), take a Retina screenshot, and copy it or send it straight to an existing chat or a new agent conversation. Also ships Chrome and Firefox extension packages (`adi-capture-chrome.zip`, `adi-capture-firefox.zip`) and a notarized Safari Web Extension (`ADI Capture.appex`) bundled inside `ADI.app`, with local/extension CORS support.
- **File attachments in messenger & embedded chats**: upload, drag-and-drop, and send file attachments in custom chats and embedded messenger views, including ACL routing, remote hub forwarding, and automatic attachment cleanup.
- **Multi-hub user discovery**: discover paired users and profiles across all unlocked fleet hubs in **Find agent or user**, the Members drawer, and the sidebar, routing DMs and custom chats to the participants' hub.

### Changed

- **Streamlined Chats sidebar & lazy-loaded threads**: simplified the Chats sidebar by removing duplicate `+` buttons and redundant filter menus, and switched Active Threads to an infinite lazy-loading list (loading 10 initially and 20 more on scroll) with folder filters applied directly to thread queries.

## 1.71.0 — 2026-12-25

### Added

- **Edit messages in the messenger**: hover any of your own messages and click **Edit** (or press `ArrowUp` in an empty composer) to edit it in place (`POST /api/custom-chats/message/edit`). Edited messages show an `edited` indicator with timestamp tooltip, automatically refresh reply quotes referencing them, and preserve unsent drafts while editing.
- **Emoji ("smiles") and stickers in the messenger**: a Telegram-style picker button in the messenger composer adds categorized emoji with keyword search, recents, and large jumboji rendering for 1–3 emoji messages, plus two built-in die-cut sticker packs (**ADI Mascots** and **Vibes**) that send immediately and format cleanly in reply quotes and the sidebar.
- **Multi-server profile and avatar sync**: **Settings → Profile** now syncs your avatar, display name, and `@username` across all unlocked paired servers on save (with a 1-click **Sync to servers** button and graceful fallback if a username is taken on a peer), and your own avatar displays across remote chats, starred users, and call participant tiles.

### Fixed

- **Images in remote chats**: `GET /api/node/<node>/api/agents/attachment/<id>` now streams raw binary bytes with the proper image/file `Content-Type` instead of falling through to the JSON proxy, fixing "failed to load image" in remote agent chats, and markdown images referencing internal `/api/...` paths now rewrite to the message's node with retry/open fallbacks.
- **Notifications arriving before chat messages**: `/api/custom-chats` and `/api/custom-chats/get` now stream over `/api/ws`, and incoming chat or agent notifications refresh the affected room and thread before playing the sound or showing the desktop alert so new messages are already rendered.

## 1.70.0 — 2026-12-25

### Added

- **Notifications inbox and preferences**: a topbar Notifications bell (`⌘⇧N`) shows what needs your attention across all agents, shared chats, and paired machines, with inline quick-reply for agent questions, Do Not Disturb mute presets, snooze, and a crisp woodblock sound.
- **Per-category notification settings** (**Settings → Notifications**): configure inbox, desktop, and sound alerts separately for **Tagged me in chats** (`@handle` mentions, `@all`, direct messages) and **Started by me chats** (need answer, finished, failed, waiting on secret unlock, goal closed, interim progress reports), plus per-chat mute/watch from the chat header bell.
- **Machine identity on human launches**: runs and agent definitions started by a person now record the originating machine id (`human@<machine>` locally, `human:<user>@<machine>` across the fleet).

### Changed

- **Unattributed API launches count as automation**: calling `POST /api/agents/run` (or GraphQL `startConversation`) without `launched_by` now defaults to `automation` instead of `human`, so background dashboard jobs and scripts no longer appear in **Started by me** or trigger **Started by me** notifications.
- **"Finished" notifications wait until a run is truly done**: a turn that ends with active awaits, queued follow-ups, an unanswered question, or open goals no longer fires a finished alert.

## 1.69.0 — 2026-12-25

### Added

- **More names for `knowledge get`**: `adi-mono knowledge show` and `adi-mono knowledge read` now work too.

### Changed

- **Services run at normal priority on macOS**: the control panel, the hives, the DNS resolver and the front door used to run in the system's background band, together with every dev server and agent run they started. They are now installed as interactive services.
- **Picking a machine changes only the tab you picked it in**: a reload keeps that tab's machine, and a new tab starts on the machine of the tab you were last in, so a link opened in a new tab stays on the machine it was opened from. Opening a task, file or knowledge reference in a new tab no longer switches the tab you are in to that reference's machine. The picker also works on Files and Tasks pages that were opened from a link.
- **Emptying a `hive.yaml` no longer stops its services**: a file that is caught empty while it is being saved looked the same. Write `services: {}` or delete the file instead.
- **The access log keeps 30 days**: older daily files under `~/.adi/mono/access-log` are removed instead of piling up forever. Ship the lines elsewhere if you need a longer record.
- **The LLM gateway's journal has a limit**: it keeps the newest 20,000 calls and 30 days (`journal_max_rows` and `journal_max_age_days` in `llm-gateway/config.toml`, 0 means no limit). The first start of the updated gateway permanently deletes older history; the database file itself shrinks only after a manual `VACUUM`.
- **The LLM gateway refuses settings it does not understand**: a key it does not know, or a route that is not an `http://` or `https://` address, now stops the start and is shown with its line, instead of being ignored.
- **`adi-mono channels connect --json` and `adi-mono mcp login --json` print the link to open at once**, before they wait for it to be used: one JSON object per line, the last one saying how it went. A script that read the whole output as one JSON value has to go by lines.
- **Tools started from the Tools page have a time limit**: a tool still going after 10 minutes is stopped along with what it was running (`ADI_TOOL_RUN_TIMEOUT_SECONDS` in the app's environment changes that), one that starts a server returns once the tool itself exits, and a very chatty one shows the first 1 MiB of each output stream.

### Fixed

Paired machines and permissions

- **One paired machine could pass itself off as another**: a request with malformed or disguised headers, or a second request on a connection that was already open or hidden in the body of the first, could reach a service with the wrong machine's identity, or with the full rights of the machine it arrived at. Every request now carries the identity of the machine that sent it, and a request that cannot be read to its end is refused by the panel, the mesh, the channel service and the MCP bridge. Update every machine you have paired: one that still runs an older version stays exposed.
- **Opening a link can no longer change anything**: a plain GET could run a GraphQL change.
- **Live updates follow a paired device's permissions** the same way its ordinary requests do, including rules for a single agent, project or knowledge base. Opening a chat from a link follows them too: a device allowed a single agent can open that agent's chats that way, and a device denied an agent cannot.
- **"Only started by me" shows your chats**: loading the chat list at the same moment as somebody on a paired device could return that person's.
- **Asking a paired machine for something it does not have says so**, instead of claiming that its ADI is outdated, and a custom chat message starts a fresh run there only when that machine says the old one is gone.
- **`mesh lock` and auto-unlock**: `adi-mono mesh lock <server>` still stops your runs there, but a device with auto-unlock on unlocks the server again within about 20 seconds. To keep it locked, run `adi-mono mesh share <server> --no-auto-unlock` first, then lock.

Agents and chats

- **Tasks no longer relaunch every 30 seconds without end**: a run that finishes with its task still open now counts as an attempt on every engine, and a task whose runs keep dying (engine logged out, provider down) backs off and asks you what to do after five in a row. A task that is stuck can be given to another agent, which starts with a full budget of its own, and a conversation that waits for your answer is no longer pruned.
- **A command that runs out of time is really stopped**: a shell command that an agent runs past its limit is killed together with the processes it started, instead of leaving them running unseen. An agent run launched from that command keeps going (macOS and Linux).
- **Long tool calls return their result**: Bash, PyCode and TsCode calls that ran longer than 30 minutes under Claude Code, or five minutes under Codex, were abandoned while they kept running.
- **Searches end**: an agent's Grep and Glob stop after a minute, or at the deadline of the code cell that called them, and say that they were cut short. Read, Edit and Write refuse a named pipe, a socket or a device instead of hanging on it.
- **Tools stay available**: starting a session of an agent no longer makes its tools disappear for a moment for that agent's other sessions, one tool whose launcher cannot be written, or whose name is only dots or longer than 255 characters, no longer takes the others with it, and an agent's start no longer hangs on a tool that hangs or leaves something running when asked for its help. Tools whose names have no Latin letter or digit, for example names in Cyrillic, each get a command of their own (`tool`, `tool-2`, ...); before, an agent with two of them had only the first. Such a tool's command may change once, and conversations started before that have to be started again to see the new name. A tool that cannot be written to disk no longer takes the agent's others with it, and the log says why. A tool named `adi-mono`, `bun` or `sh` no longer takes the place of the program that runs the other tools of its agent, which could send them into an endless loop (its command is now `adi-mono-tool`, `bun-tool` or `sh-tool`), a line break in a tool's name is no longer run as a command, and the script a new tool starts with works whatever characters its name has.
- **Tool servers**: one started through a wrapper such as `npx` or `uvx` no longer keeps running after the agent is done, one that stops reading makes a call fail at its time limit instead of hanging it for good, and when a browser blocks the sign-in page of a tool server, the chat links to it.
- **Bash commands that agents run no longer leave copies of the run's environment on disk**, tokens included. Copies left by earlier versions are deleted when ADI starts.
- **One `export UID` no longer breaks every later Bash command of a conversation.** It is a common line before `docker compose`, and bash refuses to have that variable set again.
- **An error inside the Python tool is an answer**: when the interpreter itself fails, the call returns with the reason instead of waiting for its limit, and a cell that was still running when its turn was stopped no longer blocks the next call. Cells that wrap `sys.stdout` to change its encoding work also when several in a row do it. Stopping a turn also ends a cell that is inside a long call such as a slow regular expression, along with the programs the cell started; at its time limit such a cell is interrupted and keeps its variables.
- **Resuming a Claude chat** works when its first start failed before a session was recorded.
- **Editing an earlier message in a Codex chat** makes Codex forget that message and everything after it, instead of answering with the old wording still in mind. If the answer after an edit fails or is stopped before Codex got that far, the next message tries again. In a chat from an older version, where ADI may not know which of Codex's turns answered a message, such an edit is refused instead of making Codex forget the whole conversation; the first message can always be edited.
- **A Codex chat whose first answer failed before it began** goes on with the next message, instead of refusing every message because "its thread id is missing".
- **A chat message that could not be delivered** returns to the composer, with its files and any app context, above whatever you have typed since, instead of being lost.
- **A chat that is just starting counts as busy everywhere**: a reply sent in that moment waits its turn instead of starting a second engine in the same conversation. Replies that wait together keep to the limit on runs, also when only one place is free, and use the agent as it is when they start. So do messages that wait in the queue, and once the agent is deleted they no longer start at all.
- **Slow launches are no longer reported as lost**. A run whose launcher died is reported, and frees its place under the run cap, after three minutes instead of one. A launch that gets no thread from the system fails at once with the reason in the chat and starts no engine.
- **A message typed ahead of an answer is not lost** when its turn cannot start or the app ends while the turn is being prepared: it stays queued until the turn is recorded, and a turn that cannot start shows the reason below your message. A list of chats no longer waits while another chat starts. The same goes for an answer to an agent's question and for the wake-up of an agent that waits for a time or an event, and a run that goes on after one of them is no longer reported as finished in between. When a run still waits for something else, a turn that cannot start no longer ends it. An answer or a wake-up that comes while the file of the agent, or of any model backend, has a typo waits in the queue until the file is mended.
- **Agents and triggers start even when a sign-in cannot be refreshed**: a provider that does not answer delays a start by at most 25 seconds, however many secrets are due.
- **A Codex run that uses sub-agents** goes on until its main agent is done, instead of ending with the first sub-agent's answer.
- **Signing in to Codex again** reaches the ADI backends that use it: each keeps a copy of the login, and an expired copy was never replaced, so every run on that backend failed. It does so at once when it is the same person on the same account. A login that is about to end is renewed in your own Codex folder first, so starting a backend no longer signs the desktop app or your other backends out.
- **An agent on the ADI loop tries a failed request again** when the provider is overloaded or the connection drops, instead of ending the turn and losing the work of its earlier steps. With Anthropic or Gemini, a chat no longer gets stuck after an answer that was stopped in the middle of a tool call or ended without any text.
- **An agent saved without its `arguments`**, for example from a script, keeps them; before, such a save erased its prompt and settings.
- **An agent whose file cannot be read is left alone**: when a definition or a backend file has a typo, saving the agent ends with an error that names the file. Before, the save erased the agent's prompt, its settings and its backend chain. A backend can no longer be deleted while the agents that use it cannot be read.
- **Renaming an agent** no longer fails with "FOREIGN KEY constraint failed" when one of its conversations ended on an unanswered question, and its dispatched tasks stay linked to their runs.
- **Renaming a model backend** can no longer lose one: changing only the case of its name deleted it on macOS and Windows, and a rename onto the name of another backend replaced that one. A name that is taken is refused now. The agents and groups that use a backend always come along. When one of them cannot be saved, nothing is renamed and the message names the one to mend.
- **On Linux, agent runs survive a restart or an update of the control panel** when they were started from the panel. On a node that is already installed, run `adi-mono enable` once to apply this.
- **Open chats no longer stall together** while one long conversation is being read or is waiting to start its next message.
- **A failed chat reply or task change is not sent twice** when the request to a paired machine is lost on the way, and that machine is no longer polled the slow way for ten minutes afterwards. A page left open goes back to live updates by itself.
- **A live answer that fails says so** instead of leaving the old list on the screen.
- **An app inside a chat keeps running when you expand it**, so a half-filled form keeps what was typed, and the embedded messenger keeps your text when it cannot send it. A draft that a host page puts into the messenger while a message is being sent is no longer wiped. An app or form that got shorter in full screen closes to the height of its content, and `Reload view` starts it at the height of a new one. A page that hosts the messenger is told when a run ends also for a chat that was left in the meantime. The messenger stays with the conversation you opened while a message to a new one was on its way, and context that an app attached during a send goes with your next message instead of being lost.
- **A custom chat on a machine that is no longer paired**, or whose ADI is too old for custom chats, is no longer shown as deleted: the page keeps the last copy and says what is wrong.
- **Every custom chat keeps its own unsent text**, reply target and error while you visit other chats, and a message that fails to send comes back in the chat it was written in instead of the one that is open.
- **Typing in a long custom chat** is much quicker: its messages are no longer parsed again with each key.
- **A link to a message in a custom chat** scrolls to it once, when it is opened. Your next message no longer takes you back to it.
- **Dictation**: a recording that reaches the size limit is transcribed instead of thrown away, and when transcription fails, `Try again` sends the same recording again.
- **A reply spoken to the live voice agent** no longer clears what you have typed or takes your attached files along, and one that cannot be sent is put into the composer instead of being lost.

Files, settings and other pages

- **The Files editor keeps unsaved edits and undo history** when a save finishes, when the network reconnects, when you press Retry after a failed read, and when you keep typing while a Reload is waiting. Save can no longer write one file's content over another after you switch files. A newer version on disk that had to wait for unsaved edits is loaded once you undo them, and a save that fails after you open another file says which file it was. When a file cannot be read again in the background, the editor stays open and says so, instead of an error page taking its place.
- **The bar at the bottom of the screen on a phone** gives every page room for its name: four or five are in view at a time, and a swipe over the bar shows the others. In a narrow window on a computer, the mouse wheel does the same.
- **The Updates card** says why the last update failed or was rolled back, next to the offer of that version.
- **A tab that was open during an update** reloads itself when it needs a part of the page that is gone, without showing an error page first.
- **The editor of a tool's script** stays open with your text and the reason when a save fails, and closing it with unsaved text asks first.
- **The editors for a project's files and hook scripts** no longer put the text of one file into another when the machine answers late, and they ask before they drop unsaved text. Saving over a file that an agent has changed since you opened it asks first: save anyway, or load the version on disk.
- **Selecting text in the prompt editor or the task form** and letting go of the mouse outside no longer closes it and drops what you typed, and closing a changed prompt asks first.
- **A trigger's unsaved changes are still there after a look at its log**, and its public address is right as soon as a change of relay is saved.
- **Saving a trigger no longer undoes somebody else's change to it**: when another person or an agent has saved the trigger since you opened it, the page keeps your text and asks which version to use. A new trigger cannot replace an existing one of the same name, and the form stays when the trigger is deleted elsewhere. "Save anyway" replaces only the version the page told you about, and an agent's prompt editor that you have not typed in follows a prompt saved elsewhere. A webhook that moves to another relay gives up its old address only when the change is saved. A trigger whose definition cannot be read is no longer replaced, which dropped the secret of its webhook.
- **Editing a large document in Files** no longer fills the browser's memory with earlier versions of it: the undo steps of a text hold 60 million characters at most, so a document with many pictures keeps fewer of them.
- **The table view of a SQLite file** in Files shows the first 1,000 characters of a long cell and loads the rest when you click it to edit, and an edit you have begun stays with its row when you turn the page or delete another row, instead of saving into a different one. Binary data is no longer turned into text and large numbers are no longer rounded when a cell is opened and saved, and the right row is changed or deleted even when its id is very large. A text with several lines keeps its line breaks when you edit it. A field that you were editing closes when its row is deleted, instead of coming back in the next row that is added.
- **The SQL consoles** answer at most the first 1,000 rows, or 64 MB, of a statement and say when a result was cut, and a statement that still runs after 60 seconds is stopped. Before, one statement without a `LIMIT` could fill the machine's memory and take the control panel down with it. `adi-db query` has no such limits.
- **Files no longer saves over a newer version of a file**: when an agent or another program has written the file since you opened it, the page says so and lets you load that version or save yours anyway.
- **The live status on the Trust Center** is checked once a minute for all visitors instead of on every visit, so the page shows it sooner.
- **Saving a Word file on the Files page** keeps its pictures, links, footnotes, merged cells, nested and numbered lists, and what is inside table cells; all of that used to be dropped. Pasted formulas are saved as text, and pasted tables fit the page. Headers, footers, comments, page setup and the equations of a Word file are still lost.
- **Files keeps the original of an Office file**: before a save replaces a Word, Excel or PowerPoint file, the version on disk is stored beside it, as `budget.original.xlsx` for example, and the page says what a save leaves out. If that copy cannot be made, nothing is saved. What another window has saved in the meantime is kept the same way.
- **Files asks before unsaved changes are dropped**, whether you open another file or page, pick another machine, go back or close the tab.
- **The Tasks page is much faster on machines with many tasks**: lists no longer carry every task's text, and details load when you open a task or search.
- **Chat lists load only the newest chats** instead of the whole history of every agent, every few seconds (on a machine with 1,300 chats 0.1 MB instead of 1.7 MB). Without starred agents the sidebar shows the newest 100 chats and those that are running, asking, waiting or starred; `Load more` brings the rest. The embedded messenger lists the newest 80 unless its address names agents, and the page of an app notices changes made elsewhere after up to 30 seconds. Grouped by project, the sidebar shows the names of the projects instead of their ids, in the same order under every filter. The rows stay when the next read of them fails, and an empty list says that it is loading instead of claiming that nothing matches.
- **"All sessions" and both "started by" filters** in the chat sidebar list the chats of all agents, not only those of starred ones.
- **Changes made in another tab stay**: starring agents or users, editing chat folders and arranging Home no longer undo what another tab did or wipe it from a freshly opened one, unstarring an agent before your settings have loaded no longer stars it, and an edit that fails to save is taken back and shown in the event log. Saving them, or your profile, from two tabs at once no longer fails, and a settings file that is damaged is reported and kept instead of being replaced by empty settings.
- **The name of a Home folder** can be cleared and typed with spaces; a name left empty goes back to the old one.
- **Home remembers an arrangement for narrow windows of its own**: moving an icon or making a folder in a window with fewer columns no longer scrambles the arrangement of the wide one.
- **Home, New chat and the setup page open faster**: finding an installed program no longer starts every other one to ask for its version. They no longer wait about two seconds for Antigravity's sign-in state: the last answer is shown at once, and `Check again` asks anew.
- **An error you dismissed is shown again when the same thing fails again**, on the pages of projects and tools, and so is the confirmation of a second save.
- **The Edit task dialog saves only what you changed**, so it no longer undoes what an agent changed in the meantime.
- **A change made in one tab reaches your other tabs right away**, also while the panel is refreshing that list.
- **Terminals and hook logs on a slow machine** no longer pile up requests or jump back to older output, and a terminal you open or restart no longer shows as ended while it is running. One that fails to open or hangs no longer closes or blocks the one you open after it, and the message names its workspace.
- **Calls**: a call that has lost its connection for good switches off the microphone, the camera and the screen share and waits for Reconnect, instead of coming back by itself later with all of them live. Reconnect joins at once and turns the microphone back on; until it is open, the call says that nobody can hear you yet. When a microphone chosen during a call cannot be opened, the previous one is really off while you are shown as muted. If the microphone goes away, the call says so, and Unmute asks for one again. Sharing another screen, or choosing another camera, before the first one has started no longer leaves you with none, and when a camera cannot be opened the menu goes back to the one that is on. If you choose a camera while another one is still being opened, the one you chose last comes on. When the camera you use in a call is unplugged, the call says so. The next click on Camera brings it back if it is connected again, and otherwise uses the default one and tells you. A double click on Share screen shares what you pick first, also when you close the second picker. Closing the screen picker in Firefox or Safari is no longer reported as a missing screen recording permission.
- **A blocked terminal no longer freezes the others**: typing or pasting into a program that has stopped reading its input holds up only that one session.
- **OAuth sign-ins**: a secret's sign-in is stored on the machine it was started on, two sign-ins open at once are each stored under their own secret, a malformed callback can no longer leave every later sign-in on "pending", and `adi-mono secrets oauth start` finishes once you approve in the browser instead of hanging. While the control panel is running, a sign-in from the command line goes through it, so sign-ins started at the same time no longer take each other's answer; without it, a second one is refused with an explanation. `--json` prints the link first, one JSON object per line, and a failed sign-in exits 1. Connecting a secret through the callback relay opens the provider's page in your default browser from the Mac app too, and the form links to that page until the sign-in ends, also when a paired machine misses an answer meanwhile. The page that finishes a sign-in shows only scopes that ADI knows and counts the others, so a prepared link can no longer make it say something else. So does the sign-in to a tool server in an agent's settings, which can also be cancelled or started again. Signing in for a secret from the Mac app can be finished: the page that opens in your browser asks for the name and the scope of the secret the sign-in is for. A sign-in or refresh through ADI's Google and GitHub apps ends after 15 seconds with the reason when the provider stops answering. What went wrong with a tool server's sign-in is shown with the agent it was for.
- **Usage events and agent reports stay off while their settings file cannot be read**, so an opt-out survives a typo in that file.
- **A re-embed that is already running is not started a second time**, and the settings page shows it until it has really finished. Re-embedding one knowledge base while another run is going over it waits for that run instead of putting the same notes through the model twice. The Knowledge page says why a re-embed failed, and when a paired machine did not answer within 30 seconds, that it may still be working on it.
- **A machine whose agents or chats fail to load is reported once** in the event log, and again only if the reason changes, not every few seconds with a false "Responding again." in between. The same goes for an open conversation, the list of machines and the apps on Home, and the empty chat sidebar no longer switches between "Loading conversations…" and "Conversations are unavailable." while a machine is down.

Triggers, webhooks and channels

- **Each webhook keeps its own payload**: triggers fired in quick succession could read a later delivery's body or check its signature against the wrong one. The files with the payload and the headers are removed when the handler exits.
- **Webhooks no longer go missing while a machine sits idle** behind the relay, and one that arrives at the moment the machine asks for work is delivered at once instead of up to 25 seconds later. The relay no longer queues a webhook whose body was cut off, and accepts chunked bodies.
- **More webhooks are accepted**: bodies of any content type, so GitHub's default form encoding works, and webhooks sent from a browser. A trigger made earlier from the GitHub push preset keeps its old code. The relay takes a body as large as it says it does; it used to refuse one from three quarters of that size on.
- **A webhook, icon or attachment whose connection drops partway** is no longer stored or run with only the part that arrived. A chunked webhook sent directly to the panel is answered `411 Length Required` instead of running its trigger with no payload.
- **Background triggers**: copies left running by an app that was killed are stopped on the next start instead of piling up, a second ADI app on the same store stands by instead of starting them twice, and restarting or editing one waits for the old process to exit first.
- **One broken trigger file no longer stops the others**, and the log names the file. What the file says no longer gets into the log when the trigger is launched.
- **An event trigger that cannot start** because the machine is out of disk space, memory, processes or file descriptors gets its event once that passes, for up to ten minutes, instead of missing it. Agents that wait for an event are not held up by this. Meanwhile `adi-mono status` says that triggers are on hold and what to check, instead of advising a restart.
- **When a relay key cannot be loaded**, the log, the panel and `adi-mono triggers relay-key` give the reason, and on a new install two parts of ADI no longer each make a key of their own.
- **Telegram and Slack**: long answers arrive as several messages instead of being dropped (up to ten), a channel reconnects by itself after the laptop sleeps and within about a second after a short drop, a message is not answered twice after a reconnect, a follow-up that waited for a free run slot gets its answer in the chat, an answer is kept and posted again when the service restarts while the agent is still working or the post fails, and a connection no longer breaks for good when its token reaches 400 days. A question that cannot be delivered is retried at growing intervals instead of every second. A Slack message with a file, and a voice message, document, video, sticker, location or checklist in Telegram, now get an answer: the agent is told what was sent and that it cannot open it. What you write in Telegram's rich text editor reaches the agent as text. A machine can no longer make the bot show "typing..." in a chat that is not linked to it. When Slack cannot be reached or refuses while you connect a workspace, the page says so and the same link can be opened again, up to ten times a minute. The bot answers a link code in the topic it was sent from. Editing a Telegram message, or a message that mentions the agent in a Slack channel, no longer sends it to the agent a second time; send a correction as a new message. In Slack, a mention you add by editing a message does not reach the agent either. Connections that were started and never linked no longer block a machine for good after the twentieth: each counts for a day. A Telegram group stays connected to its agent when Telegram turns it into a supergroup. Answers to one chat arrive in the order in which they were given, and one that could not be sent because the machine was offline is posted when it is back, for up to six hours.
- **A photo sent to an agent over Telegram** no longer carries the shared bot's token to the connected machine, and the agent is told that a photo was attached and that it cannot see it.
- **A channel that could not be disconnected**, because an earlier try was cut short, goes away with the next Disconnect.
- **In a Telegram group with topics**, the agent answers in the topic it was asked in instead of in General.
- **Remote MCP clients such as ChatGPT**: the bridge reconnects by itself when its connection goes silent, comes back about a second after a drop, and a tool call that finishes within 2 seconds of the connection ending still returns its answer. The connection is no longer lost for good when the answer to a token refresh gets lost on the way, and an ADI node that is in use no longer drops off a year after it was paired. They see a machine that has gone to sleep as offline after about 90 seconds, and calls to it fail within about two seconds or go to another machine that is online, instead of waiting 50 seconds. Connecting one no longer fails, with the pairing code used up, when the router cannot tell your machine about the new connection.

Dashboards, services and the marketplace

- **Services are no longer restarted for no reason**: a port registry that is busy, a full disk or a project file that cannot be read for a moment used to look like an edit and stopped services that were running fine.
- **`adi-hive --help`** prints how to use it, and `--version` its version, instead of starting a second supervisor.
- **Services that start on demand** are not stopped while a visitor still has a connection to them open, and do not answer 502 when two of them start at the same moment. One that does not stay up for ten seconds after it started to answer is retried with a growing delay, from half a second to 30 seconds, with the cause in the log. `stop_grace` holds in full when a visitor arrives while the service is closing, and helper processes that a server left behind are stopped before the next one starts.
- **Turning ADI or one of its services back on right after turning it off** (macOS) waits for the old process to stop and really starts the service, and `adi-mono enable` names any service that did not start and exits with an error. Services that need more than five seconds to stop are no longer left behind when the services' supervisor is restarted.
- **An update restarts the supervisor of your dashboards and dev servers too**, which used to stay on the old version until the next reboot, and checks that the new one answers. They are gone for a few seconds at each update. This takes effect with the update after this one.
- **Restarting all services** no longer starts an update run, or cuts off one that is in progress. With everything stopped but the updater's timer, ADI is no longer reported as running, so opening it from the Mac app starts it.
- **The Mac app can create apps from a template again**: it no longer says that Bun is missing when it is installed.
- **The front door and the mesh no longer cut off a page, an API call or an upload after ten seconds** on an app that serves its frontend and its `/api` from one host.
- **A request with very long headers** to an app that serves its frontend and its `/api` from one host can no longer send the next request to the wrong one of the two. Above 32 KiB of address and headers such a host answers 431 with a page that suggests clearing its cookies.
- **Reloading a changed service** starts the new copy only when the old one is gone, and stopping a service ends the processes that outlive the shell that started them.
- **Docker services** restart after a crash under the default `restart: on-failure`, and one that cannot start logs Docker's own error.
- **The front door and everything the hive starts can open 10,240 files** instead of 256, so more than about 120 connections at a time no longer fail, and services no longer run out of files when many are open.
- **Two installs on one machine** (for example ADI Dev beside ADI) no longer lease the same port.
- **A dashboard or trigger that starts while ADI updates its `@adi/sdk` files** no longer fails on a half-written one.
- **Marketplace updates**: a withdrawn release is really put back, an app with local changes gets an explanation instead of a false success, an update no longer brings back the hive files of the app's repository, and a bundle whose update left something behind stays marked and can be completed. An install that is interrupted carries on where it stopped, and one recorded by a newer ADI is refused instead of being installed a second time. An app that keeps data beside its code updates without force, and files that a release dropped disappear. A dashboard installed from a bundle has the icon and offers the home-screen widgets that its publisher gave it. While such an app runs, an update that would replace a database it ships waits until you stop the app.
- **Apps on your other machines** show up on the home screen about twice as fast, and a slow machine holds up the list for at most 10 seconds.
- **The mesh keeps its direct connections across a change of network**: when its UDP port is taken at that moment it keeps trying until it can open it again, instead of running over the relay for hours, and it dials paired machines again right away instead of refusing them for up to 30 seconds. The log says when the direct path is lost. When a machine cannot be reached, the page and the log name the cause.
- **ADI in the browser over the mesh** finds its connection again after the browser has put it to sleep: panels no longer answer 503, or never load, until the whole tab is reloaded. When one of several tabs is reloaded, what the panels had open through it ends with an error instead of hanging. An invite link or ticket that got damaged on the way is refused with a message instead of stopping the page. A panel that reloads itself shows the machine's page again, not the list of machines inside its own frame. A link in a panel that opens in a new tab shows that machine's file or page instead of the list of machines, and the tab stays on that machine when it is reloaded, in Safari and Firefox too. Pages of a panel that are not in UTF-8 are no longer garbled.

Tasks and workflows

- **The control panel no longer writes several megabytes to disk every second while idle**: the list of open tasks went through a temporary file once a second. Adding, editing or completing a task saves only that task, and reads no longer wait for another process's write.
- **Each task change is synced to disk before the command returns**: on a task store under about 4 MB, a power cut or system crash could undo the latest changes and then make triggers and workflows miss some later task events.
- **Agent runs and events are synced to disk too**: a power cut could undo the latest queued messages and run results, and make triggers and workflows miss some later events. A slow writer no longer holds up those who read events.
- **A leftover `tasks.json` no longer replaces the task database**: it is moved aside to `tasks.json.conflict-<time>` with a warning.
- **Renaming a project** also moves its tasks, MCP servers and dashboards to the new id, and the working directory of a task inside the project's folder. Tasks keep their own ids. The result names what still has to be put right by hand: workflows to enable again, facts bases, and agents, linked tools and workspaces that point at the old folder or id. The project's database moves too when one of its logins is being refreshed at that moment.
- **Workflows can print**: a `console.log`, or the output of a command a workflow runs, no longer fails the run or ends it early, even when it looks like a message of the workflow itself, as the output of `claude --output-format stream-json` does.
- **A workflow can import files of its own folder** (`import { x } from "./lib"`); before, it was listed as healthy, but every run failed. The list now shows what is wrong with a workflow that cannot run. When an imported file is broken or missing, a run that a schedule, an event or another run asked for fails with the message and the line, and starting it by hand says so.
- **Workflow results** of up to 256 KB arrive whole; before, results and errors were cut off at 64 KB. A failure reason that is very long is cut to 4 KB, and a crash keeps the end of its output.
- **Workflow schedules**: re-enabling a workflow or changing its cron waits for the next slot instead of starting one that has already passed, and after downtime a workflow with several schedules catches up on each of them. A schedule that was taken out and put back starts at its next slot too.
- **Workflow runs**: a step value over the 256 KB limit fails the run at once with the real reason instead of after 15 minutes, a step whose function returns nothing no longer fails the run, a `try`/`catch` around a checkpoint no longer mistakes "no answer yet" for a failure, a run that a crash stopped before it had its root task starts on the next sweep if it is less than a day old, `ctx.waitFor` finds its event however many others came before it, and a store that is locked or out of space no longer counts against a run: it is attempted again. Runs can still be read when the disk is full. A run goes on about a second after the task, child run or event it waits for, instead of up to five minutes later when that came at the wrong moment, and a stored copy of a workflow that was cut short is repaired. A workflow file that is broken or hangs is tried again once a minute, or as soon as it changes, instead of every second, so it no longer holds up agents, goals and tasks. Events that arrive while `bun` cannot be started wait, and start their workflows afterwards.

Knowledge, facts and search

- **Two notes with the same title added at once** are both kept.
- **The Knowledge page**: the dialog of a note stays open until its save has ended, so a failed save keeps your text and shows the error. Dialogs work while a re-embed runs; only saving or deleting a note of the base that is being re-embedded has to wait, and the dialog says so. After `Embed base` a note found by a search is shown as embedded, also when the re-embed failed partway or a paired machine finished it after the time limit.
- **Searching all knowledge bases** takes about a third of the time on a machine with many of them. One base that cannot be read no longer fails the search: `adi-mono knowledge search` names each base it had to leave out.
- **Fact bases**: a second ruling on a pair replaces the first, a classifier answer with a stray brace no longer loses the verdicts behind it, a fact that replaces another keeps its sources, and a batch can no longer land twice when two calls commit it at once. Writes wait for each other instead of failing with "database is locked". A dropped `--from '#N'` stops `facts tx commit` only when a fact that lands would rest on it, and the refusal says what to do.
- **Code search after a change of the embedding model** names the model the index was built with and asks for `adi-mono indexer index`, instead of failing or ranking against the old vectors, an embedding service that cannot be reached no longer costs the vectors that are there, and a run that could not index every file ends with exit code 1. The embedding settings page says that a project needs a re-index when its last rebuild was cut short, was made by an older version or left files out. A symbol whose text is too long for an OpenAI-compatible endpoint is indexed by the beginning of its text, instead of making every run fail. A search in an index that a killed or failed run left unfinished says that the results may be partial.
- **Knowledge search follows a changed embedding model** in the panel and the MCP tools without a restart, also when the change was made on the command line. Before, searches by meaning came back empty until the panel was restarted.
- **Code search from several agents at once**: `adi-mono indexer` can search and list a project while another process is indexing it, with a note that results may be partial, `indexer index` waits up to ten seconds for its turn instead of failing at once, and names with `.`, `/`, `-` or `::` in them are found.

Stability under load

- **"Too many open files"**: the control panel, the webhook relay and the LLM gateway raise their open-file limit at start and pause after a connection they could not accept, instead of spinning or exiting. The panel shows the limit as `fd_limit` on its first log line. The relay answers a request that takes too long to arrive with `408 Request Timeout`, instead of keeping its connection for days, and gives up on an answer that nobody reads after a minute.
- **The event log no longer holds up the services that write to it**: a repeated warning is stored at most five times a minute with a count of the rest, a warning waits 25 milliseconds at most and an error a quarter of a second, however slow the disk is or whoever holds the log, each service keeps one connection open, and a failing `adi-mono` command gives the log one second and exits. Warnings that come while the log is locked are stored once it is free, instead of only being counted.
- **The access log keeps every record of the day** even when the front door created the file first, and no longer fills with `UNKNOWN / -> 400` lines.
- **Far less work behind an open panel**: the chat's agent list is about 96% smaller on a machine with many agents, chat actions no longer reload every agent and profile, read-only requests no longer refresh every open view, and agents, sessions and runs are read once per refresh instead of several times.
- **The ADI app uses far less disk while it stays open**: the chat lists it keeps for your next visit are stored every five minutes and when you leave the page, instead of on every update.
- **Saving the same file from two places at once** no longer fails with "No such file or directory" or leaves a half-written file behind, and changing one setting in a file that cannot be read is refused instead of resetting all the others. The same goes for `adi-mono secrets policy`.
- **The first secrets of a fresh install**, stored from two places at once, no longer leave one of them undecryptable, a full disk at that moment no longer locks the store, and renaming a project no longer warns about secrets that did move. While a project is renamed, only its logins can come late; its other secrets are there at once.
- **The LLM gateway's placeholder substitution** no longer drops a request with a non-ASCII character in its prompt, and leaves a `§` of the prompt's own alone. The gateway answers 400 to a request whose headers do not say how long its body is, or whose body is compressed, instead of sending the provider something it cannot read.

Mac app

- **The Mac app no longer checks its services every two seconds while its window is hidden**, closed or covered: it checks about once a minute then, and at once when the window comes back into view. Closing a tab gives its memory back; before, each kept 140 to 300 MB until the app was quit.
- **The Mac app asks before unsaved edits are lost**: closing a window or tab, reloading and quitting used to drop what you had not saved on the Files page without a word.

Windows app

- **The tray app no longer checks ADI's status every two seconds all day**: it asks about once a minute, and at once when you point at its icon, open its menu, or start or stop ADI. A check that hangs no longer stops all later ones, and after "Stop ADI" the icon no longer goes back to saying "Running".

iPhone app

- **A message that could not be sent goes back into the composer** also when you have typed something else in the meantime: it is put above the new text, and the reason stays on screen.
- **Pairing**: chats, the node list and services keep working while an invite is being spent, a pairing under way when the phone changes network carries on, and a machine you forget and pair again under the same name opens right away without restarting the app. When an invite has expired or was used before, the pairing sheet says so and lets you scan another one. If you close the sheet before the answer comes, the reason is in the event log on the Fleet tab.
- **The control panel on the phone**: buttons that ask before they act now work, and so do links that open a new tab: the panel's own pages and the apps of your paired machines open inside the app, other sites in Safari, mail addresses in Mail. Links in a chat to an app with a dot in its name, such as `app.nosh.adi`, open in the app too, and links to apps keep their exact address.

## 1.68.0 — 2026-12-24

### Added

- **Task comments**: first-class comments on tasks across the CLI (`adi-mono tasks`), REST and GraphQL APIs, MCP tools, SDK, ACL rules, and the Control Panel task activity feed.
- **OAuth via the callback relay**: a secret can now be obtained without any inbound connection to this machine — this node registers its own stable callback URL on `callback.withadi.dev`, sends the browser to the provider (X first, plus Google, GitHub and Slack), and pulls the authorization code back itself, exchanging it with a client id/secret that stays in this node's own `adi-secrets` and never a shared worker. Reachable as a third "Callback relay" value source on the Secrets page's create form (provider picker, **Connect**, and **Show callback URL** for registering with a provider's portal before a client id even exists) and from the CLI (`adi-mono secrets oauth start`/`callback-url`). A due callback-relay secret refreshes itself wherever a value is read — `/api/secrets/reveal`, `adi-mono secrets get --reveal`/`read`, and agent/trigger run injection all go through the same refresh-or-reveal path.
- **Execution timeline trace waterfall**: inspect agent runs on a full timeline waterfall with span details, accessible from chat headers and Live Graph.
- **Agent session self-rename (`agent_title`)**: agents and the CLI (`adi-mono sessions`) can set a dedicated `agent_title` separate from user-assigned titles across conversations and APIs.
- **Expert mode, conversation tools drawer & review controls**: added an Expert Mode toggle, a conversation tools drawer, reviewer autocomplete, and custom focus area selection.
- **Control Panel UI polish**: added an animated ADI page loader, toast notification popovers, multi-select assignees, and a redesigned Jira-style task modal.
- **ADI Trust Center (`trust.withadi.dev`)**: added the public trust and security portal on Cloudflare Pages.

### Changed

- **Reply queue defaults to `asap`**: queued follow-up replies now default to `asap` delivery across agents, channels, MCP, custom chats, and the chat composer.

### Fixed

- **Silent runner exits & scoped stop**: runners that exit without emitting a terminal record now synthesize an error outcome (`exited_without_result`) without penalizing task dispatch retries, and `adi-mono agents stop` supports `--run-id` scoping.
- **PyCode/TsCode background job completion**: removed the `exec` prefix that bypassed the shell `EXIT` trap, isolated background commands with atomic `.exit` writes, and fixed a completion-check race.
- **Atomic knowledge note & vector storage**: compute embeddings before writing SQLite, persist note + FTS + vectors in one transaction, heal missing embeddings on retry updates, and surface actionable warnings in CLI and MCP responses.

## 1.67.0 — 2026-12-22

### Added

- **Telegram-style Chat Folders in the Chats sidebar**: organize agents, custom group chats, paired fleet users, pinned threads, and active threads into non-exclusive scrollable folder tabs synced per user in `user_config` (`chat_folders`). Supports item-type rules, machine/project scopes, explicit include/exclude overrides, live attention and running tab badges, drag-to-folder, per-folder custom ordering, right-click folder membership menus, and one-click recommended folders.
- **Role- and rule-based ACL across all surfaces**: added fine-grained permission presets and `<permission>[@<resource_glob>]` allow/deny rules (`adi-acl`) enforced across mesh peers, REST/GraphQL APIs, CLI, and Control Panel UI.

### Fixed

- **Full agent catalog search across Find agent/user, sidebar search, and Chat Folders**: always load and merge the complete agent catalog rather than overwriting it with the starred-only `Conversations` subset, so unstarred agents remain searchable in **Find agent or user**, the Chats sidebar search box, and the **Chat folders** picker (and stay visible inside folders that explicitly include them).

## 1.66.0 — 2026-12-22

### Added

- **Redesigned `/setup` onboarding & automatic CLI pairing**: streamlined provider setup with 1-click CLI installation and automatic background pairing (`claude setup-token`, `codex login --device-auth`, `agy login --no-browser`), detected local account identity and plan metadata, an optional Step 2 prestep for model/permissions and Amazon Bedrock / Vertex / custom API servers, and a Playwright E2E persona test suite.
- **Post-onboarding quick actions, auto-starred primary agent & Find-agent hint**: fresh single-agent installs automatically star `adi-agent` so new users land ready to chat instead of an empty screen, while keeping a dismissible **Find agent or user** hint arrow persisted in `user_config` (`seen_find_agent`) until clicked. Both `/chats` (for `adi-agent`) and empty Home propose quick actions (**Import a project**, **Create a project**, **Create an app**, **Browse Marketplace**, plus conditional **Migrate from Claude Code / Codex** only when prior local sessions or configs exist).
- **`ReportToAdi` bug & feedback webhook tool**: lets agents submit structured bug reports and feedback with user approval, plus platform-wide and per-agent controls.

### Fixed

- **Marketplace instant styling & empty catalog state**: bundled `marketplace-store.css` into the main stylesheet to eliminate unstyled flashes and lazy CSS preload errors when navigating to `/marketplace`, and improved the empty-catalog state with a **Refresh catalog** action.
- **Hive front-door probe**: gated front-door health probes on install state and targeted the selected node in Control Panel.

## 1.65.0 — 2026-12-21

### Added

- **Server-side user personalisation (**Settings → Profile**)**: upload a custom avatar stored on the server (`/api/user/avatar`), set a custom `@username` (validated and unique per server), and set a custom display name (`/api/user/profile`, `/api/user/profiles`) with a live chat preview and 1-click **Copy from This machine** sync for remote servers. Custom avatars, display names, and handles appear live across custom chats, reply quotes, DM headers, sidebar DMs, starred users, mention autocomplete, and calls.
- **Remote custom chats in the Chats sidebar**: custom chats created on selected remote machines now load and appear in the unified draggable sidebar alongside local custom chats, pinned chats, and agents, with scoped open, rename, hide, delete, and copy-link actions and graceful handling of older remote nodes.
- **Messenger UI redesign & reply quotes**: redesigned custom/people chats into a compact Telegram-style feed with a 36px avatar gutter, color-coded senders, 5-minute consecutive message grouping, calendar date dividers, floating hover actions, structured reply-to-message quote blocks (`reply_to` / `reply_to_id` with click-to-jump and double-click to reply), unified `@mention` styling, and warm highlight pings when you or `@all` are mentioned or replied to.
- **Paginated agent subchats & sidebar drag handles**: moved per-agent subchat browsing onto a dedicated paginated agent view and added drag handles to reorderable sidebar rows.

## 1.64.0 — 2026-12-21

### Added

- **Full React control panel migration (retired Leptos `adi-webapp`)**: migrated all remaining control-panel views to the React `primary-ui` frontend — including the `⌘K` Command Palette, Conversation Tools Drawer (goals, review, tokens, prompt, terminal), Live Graph, Onboarding, Agent Simulator, PWA support, and Settings pages for Projects, Hive, Mesh, Ports, Database, Tools, Workflows, Usage Events, and Channels — and removed the legacy `adi-webapp` WASM crate.
- **ADI design system refresh**: aligned the control panel with the ADI landing visual language using bundled **Geist** & **Geist Mono** (tabular figures and slashed zeros), a warm obsidian/paper surface ladder with dark and light parity, a disciplined `#E8532A` vermilion brand accent for primary CTAs and active indicators, colored 3-hex ADI mark, live status dot on the machine selector, subtle dot-grid Home canvas, and refreshed floating dock, Tasks, and Chat composer styling.
- **Expanded live voice providers**: added **Gemini Live**, **ElevenLabs**, **xAI Grok**, **Deepgram**, and **Ultravox** realtime voice providers alongside existing live audio support.
- **Draggable pinned chats**: moved pinned chats into a dedicated draggable top section of the chat sidebar and simplified the Home floating dock.

## 1.63.0 — 2026-12-21

### Added

- **MCP Apps (`io.modelcontextprotocol/ui`), tool `ui.html` templates & inline UI snippets**: render interactive sandboxed MCP App frames from attached MCP servers in chat, folded tool steps, embedded messenger, and Agent Editor; attach and edit per-tool `ui.html` views (`adi-mono tools ui` and Agent Editor); and render opt-in assistant `adi-ui` / `adi-snippet` HTML blocks with hardened CSP and user-interaction guards.
- **Call media engine & cross-machine calls**: added adaptive jitter buffering, streaming audio resampling (16kHz/24kHz), DTX silence gating, adaptive visual capture, auto-reconnect, device selection, multi-screen switching, live `/api/ws` active-call push, and cross-machine WebSocket call proxying (`/api/node/<node>/api/calls/ws`).
- **App Center lifecycle & live ADI reference blocks**: added start/stop/restart, project assignment, create/delete, and status/machine filters in App Center (with its own navigation section); live metadata resolution in `ResourceBlock` cards; `[[` reference autocomplete in the composer; `custom-chat` ADI refs; and `?node=` deep-linking across Tasks, Knowledge, and Files.
- **Remote MCP multi-node detach & new tools**: added per-node detach, manual pairing code and per-grant scope editing in **Settings → MCP Access**, `adi_knowledge_list_notes`, `parent` filtering on `adi_tasks_list`, `status` updates on `adi_tasks_update`, optional `agent` on `adi_agent_runs`, and automatic `adi-mcpd` front-door provisioning.

### Fixed

- **Remote MCP router security & tunnel reliability**: authenticated node pairing, grant revocation, and node detach; fixed scope intersection so read-only approvals cannot widen to `adi:all`; added WebSocket heartbeats and reconnect-safe shard RPC tracking; negotiated `mcp-app` vs Skybridge MIME types per client; and fixed widget status/error handling.
- **Multimachine custom chats & draggable sidebar**: eliminated concurrent poll lost-update races and 30s offline-node stalls; added background relay watchers, accurate relay-round counting, `@local:` mention disambiguation, Stop and `pending_question` UI, and non-destructive sidebar drag reordering.
- **Embedding similarity & Week Timeline analytics**: added multi-base round-robin fairness, bounded top-K pair scanning, and vector corpus caching; fixed local-midnight bucketing, filtered day-header totals, DST boundaries, remote machine switching, and deep-link URL sync.

## 1.62.0 — 2026-12-20

### Added

- **Multimachine custom chats & paired users in chat sidebar**: create persistent group or direct chat rooms combining any mix of local agents, paired-node agents, and paired fleet users via **Find agent or user**; star users to the sidebar; rename, hide/unhide, or delete rooms from right-click context menus; drag and drop custom chats and agents together in one unified sidebar list; and tag agents (`@agent`, `@node:agent`, or `@all`) with automatic agent-to-agent mention relay and interactive mention pills.
- **Server-relayed voice, video & screen-share calls**: start or join live multi-participant calls in any single or group chat via `/api/calls/ws` (single upload per participant fanned out in memory by `adi-app`, working across local HTTPS and iroh mesh), with mute/deafen, camera video, screen share spotlight, and a floating call bar across pages.
- **ADI Custom Links & Custom Blocks (`[[adi:...]]` / `![[adi:...]]`)**: structured inline chips and standalone card blocks for chats, tasks, knowledge notes, agents, files, and apps with dual plain/HTML clipboard copy and live inline-chip editing in the composer.
- **App Center (`/apps`, `/apps/:appId`) & comment-style activity feeds**: dedicated App Center view with last-opened tracking and newest-first comment-style `@agent` activity feeds across apps, tasks, and knowledge notes.

## 1.61.0 — 2026-12-19

### Added

- **ChatGPT & remote MCP integration (`adi-mcpd`, `mcp.withadi.dev`)**: added a Streamable HTTP MCP server (`adi-mcp-server`) and Hive daemon (`adi-mcpd`) exposing 19 annotated tools (agents, runs, knowledge, tasks, status, search/fetch) with Skybridge UI widgets, outbound WebSocket bridge to the OAuth 2.1 `mcp.withadi.dev` router, 1-click **Settings → MCP Access** setup and Fleet attach in the primary UI, `adi-mono mcp expose` CLI commands, and OpenAI & Claude plugin packages.
- **Knowledge embedding similarity engine**: find semantically similar notes (`similar`), scan near-duplicate pairs (`pairs`), and compute semantic clusters and 2D similarity maps (`clusters`) via CLI, REST, GraphQL, and primary UI views.
- **On-demand SNI TLS certificates in Hive**: `adi-hive` now mints SNI TLS certificates on demand for any `.adi` host.
- **Week Timeline analytics tab**: added a Week Timeline tab with a chart division selector on the Analytics page.
- **Live WebSocket push for chat, fleet, and diagnostics**: moved remote chat lists, agents, fleet state, and diagnostics onto `/api/ws` live push.

### Fixed

- **Sleep/wake mesh reconnection**: `adi-mesh` detects sleep/wake transitions and automatically retries stale pooled gateway connections.
- **Stale lazy chunk recovery**: primary UI recovers from stale lazy-loaded chunks across upgrades, and `adi-app` returns `404` for missing static assets instead of the SPA shell.
- **Test harness access logging**: `adi-events` suppresses default access log writes inside `cargo test` harnesses.

## 1.60.0 — 2026-12-17

### Added

- **Active threads GraphQL query (`activeThreads`)**: added `QueryRoot.activeThreads` returning `Conversation` items across all agents (needing answer, running, awaiting, starred, or recent) independently of `featured_agents` and per-agent pagination limits, and wired the primary UI chat sidebar to load active threads from it.

## 1.59.0 — 2026-12-17

### Added

- **GraphQL API & live WebSocket push**: added `/api/graphql` alongside live `/api/ws` subscriptions for primary UI pages (tasks, knowledge, agents, and chat), with automatic version gating (`>= 1.59.0` / Enterprise `>= 2026.41.0`) so older paired nodes fall back to REST cleanly without 502 errors.
- **System access log & observability stack**: `adi-hive`, `adi-app`, and `adi-mono` record structured daily JSONL access logs shipped to VictoriaLogs with provisioned Grafana dashboards.
- **Embedding backends settings & users settings**: manage embedding backends with consumer re-embed and live index status, plus Users settings in the primary UI.
- **EmbedMessanger draft prefill**: prefill chat drafts via URL query parameters and `postMessage`.

### Changed

- **Canonical chat routes**: moved primary UI chat URLs from `/interface` to `/chats` and `/chats/:runId` (with legacy redirects preserved).

### Fixed

- **Faster `/api/agents` & agent launches**: batched session liveness, awaits, queues, and pending questions in `agents_state()` with atomic stale-PID cleanup, cutting local `/api/agents` latency by ~6×.
- **Conversation pagination & sidebar stability**: fixed agent conversation **Load more** and eliminated unnecessary layout and sidebar rerenders.

## 1.58.0 — 2026-12-16

### Added

- **Local embeddings & semantic code search upgrades**: added optional `doc_prefix` and `query_prefix` fields to embedding backend manifests (plus `Embedder::embed_query`, `--doc-prefix`/`--query-prefix` CLI flags, and API fields) so asymmetric models like `embeddinggemma` and `qwen3-embedding` use their trained prompts; excluded unit tests by default in semantic code search (`--exclude-tests`, with `--include-tests` / `--exclude-tests=false` to opt in); and switched `OllamaEmbedder` to batched `/api/embed` requests for faster local indexing.
- **Zero-install `@adi/sdk` TypeScript client**: seeded a ready-to-use Bun TypeScript SDK for interacting with the local ADI platform.
- **Marketplace external file references**: triggers and agents in marketplace bundles can now reference external files.
- **Remote node directory browsing**: open directories on paired remote nodes directly from the primary UI.

### Changed

- **Primary UI polish**: unified chat status colors (waiting grey, running blue, question orange) and made pending awaits concise and actionable.

## 1.57.0 — 2026-12-13

### Added

- **MCP OAuth 2.1**: global and per-agent OAuth 2.1 support for MCP servers, plus an interactive chat login flow when an agent needs MCP authorization.

### Fixed

- **Load more in grouped chat lists**: percent-decode HTTP query parameters (`%3A`, `%2C`, `+`) on the server so per-agent and per-project **Load more** requests (`group_more`) load older conversations instead of being silently dropped.

## 1.56.0 — 2026-12-13

### Added

- **Agent avatars & onboarding guide**: customizable agent avatars (predefined presets and custom image uploads synced across clients), a clickable avatar picker modal in Agent Settings, and a no-starred-agents onboarding guide in the Chats sidebar.
- **Active threads & agent status**: resized agent avatars, added an **Active threads** section, and surfaced **Idle** status on agent cards.
- **Agent Settings UX**: clear warning banners and `Needs LLM backend` badges when no LLM backend is configured (on the machine or on an individual agent), a searchable modal **LLM backend picker** with runtime/group filters and chain-order badges, and a sticky top action bar (`Delete agent` / `Cancel` / `Save changes`).

## 1.55.0 — 2026-12-13

### Added

- **Agent-centric Chats sidebar**: groups conversations by agent with native server-side per-agent pagination (`?group=agent`, loading 3 newest chats plus all active/waiting chats per agent), collapsed-by-default agent cards with orange (needs answer) and blue (running/waiting) count badges, compact circular robot avatars, right-side machine hover popover, pointer-based drag-and-drop reordering, a **Find agent** dialog, minimal new-chat prompt in agent mode, hover hide with undo notice, and server-stored per-user featured agent config (`GET/PUT/POST /api/user/me/config`).
- **Chromeless messenger embed route**: `/embed/messanger/full?agents=...` for embedding multi-agent chat directly.
- **Analytics page & Tasks board view**: new **Analytics** sidebar page with token usage and global time range filtering, plus a Kanban board view on the **Tasks** page.
- **Settings & LLM providers**: new **Agents** section in Settings with modal pickers, prompt editor, Claude SDK OAuth token env selector, and per-backend model override; added `llama.cpp` to Installed software and support for OpenRouter, `llama.cpp`, Mirai Labs, and OpenAI-compatible LLM providers.
- **Files workspace additions**: interactive PPTX presentation viewer, Office beta warning, and git diff view (`From`/`To` selectors) in the file editor.
- **Marketplace Store upgrades**: adopted the ADI Store layout with full Store listing fields, clickable gallery thumbnail strip, downloadable custom binaries element kind, standardized install deep-link handoff across web/macOS/iOS, `adi` as the default official marketplace name, and clean rebase-based bundle updates.

### Fixed

- **Claude SDK login resolution**: resolved credentials in one place and refused credential overrides.
- **Marketplace & link polish**: reset/advance stale bundle clones on element install, disabled file-path auto-linking in package READMEs, preserved current URL scheme on Open/home links, and vendored SheetJS 0.20.3 for XLSX support.

## 1.54.1 — 2026-12-10

### Changed

- **Markdown files in `/files`**: dropped the separate `Interactive` mode so `.md` files open directly in **`Split`** mode (`Split | View | Raw`) using the full `CodeEditor` on the left with the H1–H3 & formatting toolbar and live interactive preview on the right.

### Fixed

- **Unified `⌘Z` / `⇧⌘Z` (`Ctrl+Z` / `Ctrl+Y`) undo and redo across all file editors**: works reliably in browsers and the macOS app (`WKWebView`), including after toolbar formatting actions, spreadsheet edits, and rich document edits, while preserving the cursor position inside `.docx` and `.docs` documents.

## 1.54.0 — 2026-12-10

### Added

- **Files workspace (`/files`) with multi-mode viewing and editing**: browse the ADI store and open files in **Interactive**, **Split**, **View**, and **Raw** modes — including multi-sheet **XLSX**, **CSV**, and **TSV** spreadsheets, rich **DOCX** and **DOCS** documents, split live **Markdown** with interactive checkboxes, and a **SQLite** studio (table browser, inline cell editing, row insert/delete, schema inspection, and read-only/read-write SQL console), plus TOML, YAML, and TSX syntax highlighting.
- **Native macOS window tabs (`Cmd+T`) and clickable chat file links**: file paths in chat transcripts open directly in `/files` in a new tab or ADI window.
- **Control panel section in Settings**: inspect installed version and read the paginated multi-version release changelog directly in `/settings`, alongside faster cached loading for Installed software.
- **HTTPS by default on macOS and Windows**: automatic HTTPS redirect, macOS Touch ID DNS/SSL helper, Firefox trust policies, and single-prompt Windows setup without startup UAC.
- **Inline image delivery for Claude agents**: send attached images directly to Claude over `stream-json` stdin, and fail fast if an image cannot be delivered.

### Fixed

- Local TLS setup now recovers cleanly from a stale same-subject ADI local CA in system trust stores, and Windows setup re-prompts for routes installed without a trusted CA.
- Polished Home links, chat tool calls, markdown table cell wrapping, button icons, and theme preferences.

## 1.53.0 — 2026-12-09

### Added

- **Freeform desktop mode on the Home page**: arrange apps freely on the desktop canvas with iOS-style folders, a floating dock, right-click context menus, custom URL icons, and a **Home** desktop settings section in Settings.
- **Real image icons for dashboards**: dashboards can now use image icons across the local API, mesh sync, and web UIs, including marketplace-installed apps.

### Fixed

- Removed noisy inline error notices from the Home page.

## 1.52.1 — 2026-12-02

### Fixed

- **Codex conversations no longer fail to resume on await wakes or follow-up replies due to non-identity drift.** The resume fingerprint (`adi.codex-auth.v5`) now ignores routine Codex writes to user/project `config.toml` (such as `[projects]` trust entries, notices, TUI/desktop preferences, plugins, and model selection), ADI's own injected platform variables (`ADI_LEASE`, `ADI_LEASE_URL`, `ADI_KNOWLEDGE`, `ADI_MEMORY`, etc., unless explicitly referenced as a provider `env_key`), and `.git` markers when no ancestor `.codex/config.toml` sets auth or state keys.
- **Codex resume drift errors now name what changed.** Genuine login, credential, binary, home-path, or config changes log a warning and report the exact component that drifted instead of an opaque mismatch.
- **In-flight Codex threads migrate cleanly across fingerprint versions.** Fixed `engine_session_id` lookup so existing `v4` (and older) threads carry their thread ID forward on resume instead of failing with a missing thread ID, while continuing to refuse unverifiable threads.

## 1.52.0 — 2026-12-02

### Added

- Codex (`process:codex` and `pty:codex`) parity upgrades:
  - Registers ADI's built-in `adi-mono mcp-serve` MCP server (`Bash`, `Await`, `Ask`, `PyCode`, `TsCode`) on both `process:codex` and `pty:codex`.
  - Composes the full platform system prompt (agent instructions, workspace location, knowledge base, spawn rules, platform markers, and CLI tool help) and delivers it natively via Codex's `developerInstructions` / `developer_instructions` instead of prepending it to the first user message.
  - Supports unauthenticated HTTP MCP servers and arbitrary multi-header HTTP MCP servers via Codex's `env_http_headers` (keeping header secrets off `argv`), and enables declared MCP servers on `pty:codex`.
  - Enables reasoning summaries (`summary: "auto"`) with live reasoning delta streaming and advertises `thinking` capability on `process:codex`.
  - Delivers image attachments natively as `localImage` items on `process:codex` turns.
  - Supports conversation rewind on `process:codex` (mid-thread via `thread/revert` and full reopen from turn 0).
  - Reports turn `duration_ms` and MCP tool call error payloads in `codex_stream`.

## 1.51.0 — 2026-12-02

### Added

- Settings -> **LLM backends** and **Installed software** pages in the primary interface: guided quick setup, inline encrypted Secrets helper, live connection testing, fallback groups, multi-source CLI auto-detection with per-backend software selection, and zero-token live SDK model discovery for Claude Code, Codex CLI, and Google Antigravity.
- Chat usability improvements in the primary interface: double-click chat titles to rename, transcript compaction, chat preferences in Settings, and knowledge timeline events.

### Fixed

- Codex-backed agents signed in with ChatGPT now allow multi-turn resume on any `codex-cli` version `0.154.0` and newer (including `0.173.0` and future releases), removing the `0.163` upper version cap.

## 1.50.0 — 2026-11-28

### Added

- A Tasks page in the primary interface: browse projects and subtasks, filter and search tasks, create or edit them, change their status, and open linked conversations and activity history.
- A Knowledge page in the primary interface: browse shared, project, and agent knowledge bases, create and edit notes, search by meaning or text, and re-embed stale notes.
- Both pages can work with this machine or a selected paired machine, and have entries in the main navigation.

## 1.49.0 — 2026-11-28

### Added

- Chat transcripts show agent, task, workflow, and wait actions as named timeline rows. Click an *Agent started* row to open the child conversation, including on paired machines.
- Each turn shows when it started.

### Fixed

- Commands that launch agents keep their original tool details, with the launch shown as a separate event.
- Internal turn-start and turn-end markers no longer appear as agent replies.

## 1.48.2 — 2026-11-27

### Security

- Updated dependencies to address published advisories in networking, TLS, archive handling, SQLite, and the web tooling. Replaced the unmaintained date/time and YAML dependencies with maintained libraries.

### Added

- Every CLI command group now supports `llm` and `llm help`. Agents receive guidance and command arguments automatically instead of a bare list of commands.
- Find hidden conversations with *Include hidden* in the chat filter menu, and restore them with *Unhide* in a chat's context menu. This works across the selected paired machines too.

### Fixed

- Expanded tool-call details stay open as an answer grows and new calls arrive. A failed refresh keeps the existing details visible and offers *Retry*.

## 1.48.0 — 2026-11-27

This release also includes the chat improvements prepared for 1.47.0, which was not published:
find and restore hidden chats, and keep opened tool calls in place while an answer grows.

### Added

- **Every command group answers `llm`.** `adi-mono dns llm`, `adi-mono tasks llm`, and the same under every other group now print help written for an agent: what the group is for, the rules that keep a caller out of trouble, and every command with its arguments. Before, this worked only for `facts` and `workflows` and was an error everywhere else. Agents benefit without any change on their side: the built-in tools (`adi-tasks`, `adi-knowledge`, `adi-agents`, `adi-dns`, …) now give each agent this help instead of a bare list of command names, so it no longer has to run `--help` on every command before it can start.

## 1.47.0 — 2026-11-27

### Added

- **Find hidden chats and bring them back.** Turn on *Include hidden* in the chat filter menu to list hidden conversations alongside the others, on this machine and any selected paired machines. Hidden chats have a crossed-out eye icon; choose *Unhide* from a chat's context menu to bring it back to the ordinary list. The checkbox works with the selected filter and starts unchecked on each visit.

### Fixed

- **Opened tool calls stay open while an answer grows.** When an agent added another call to an expanded group, the group used to show "Loading activity" again and close the call details you were reading. Those rows now stay in place as new calls arrive and the answer finishes. If a refresh fails, the existing details stay visible with an error and a *Retry* button below them.

## 1.46.0 — 2026-11-26

### Changed

- **Messages that queued up behind an answer are now asked together, in one turn.** Type three messages while an agent is still working and it used to answer them one at a time: the first got a whole turn before the second was even read, so the agent acted on an instruction the third message was about to correct, and each answer cost a turn of its own. Now, when the answer in flight ends, everything that was waiting — messages you typed, awaits that fired, an answered question — goes to the agent at once, oldest first, and it is told to read all of it before acting. In the chat nothing is merged: each message stays its own bubble with its own attachments and its own sender, followed by the one answer to all of them. While more than one message is waiting, the queue above the composer says so — "3 messages will be sent together" — and each can still be cancelled on its own before it goes. A message sent to an idle conversation still starts at once, and "send now" on `harness:adi` is still heard mid-answer as before. A very large backlog is split: one turn takes about 64 KB of queued text and the rest follows in the next. Because the agent received the batch as a single message, **only the first message of a batch can be edited** (rewound to); editing it removes the rest of the batch with it, as editing any message removes what came after.

## 1.45.1 — 2026-11-25

### Fixed

- **A full disk no longer stops awaits, event triggers and workflows until the next restart.** When the disk filled, even for a few seconds, the part of the control panel that fires awaits stopped for good, and so did the delivery of events to triggers and awaits and the running of workflows. The panel itself stayed up and every status read as healthy, so nothing said that a conversation which had ended its turn waiting would never be woken, that a background job's result would never be reported, or that an event trigger would not fire; it lasted until the panel was restarted, which then delivered everything overdue at once. The cause was the line that reports a failed write to the log: with the disk full that line could not be written either, and the failure ended whichever loop had tried. Such a failure is now reported without that risk, and each of these loops is started again by itself if it ever fails, with what happened recorded in Diagnostics — once the disk has room again if it could not be recorded at the time. **If your disk has been full since the panel last started, restart the panel after updating**: an already-stopped scheduler does not come back by itself.
- **An await whose check cannot be run tells you, instead of polling in silence.** A check that the shell cannot find or execute (exit 127 or 126 — most often a command that is not on the minimal `PATH` a check runs with), or whose directory no longer exists, was read as "not yet" and asked again for as long as the await lived: up to seven days, without a word. After three such results in a row the conversation is now woken and told what went wrong, so it can register a check that works. A check that runs and says "not yet", or runs out of time, keeps polling as before.
- **The Hive's "relaunching runner" warning says why.** It now names how the service ended — its exit code or the signal that killed it — and how long it had run. Before, the reason was only on a line Diagnostics does not keep, so a service restarting every thirty seconds was recorded as thousands of warnings that said nothing about what failed. Diagnostics also keeps every detail a warning carries, not only one named `error`.

### Added

- **Status says whether awaits are actually being fired.** `adi-mono status` shows when the scheduler last ran — `awaits ticked 1s ago` — on the App line. If it has not run for ninety seconds, or an event has gone undelivered for two minutes, the App service is shown as *running, degraded* with the reason and for how long, and the same is in `--json` as `problems`. `adi-mono agents awaits list` ends with the same number, as a warning when the scheduler has stopped; `agents runs` warns when a run it lists as waiting is waiting on a scheduler that has stopped; and registering an await at such a moment says that it will not fire, rather than "you will be woken". A poll in `agents awaits list` also shows how many times in a row its check has said "not yet" and what it last printed, and an await dropped at the end of its seven-day lifetime is kept in `--history` with that count.

## 1.45.0 — 2026-11-24

### Added

- **Code-only agents: one tool — an interpreter — with every other tool a function inside it.** Switch an agent to *Code only* and it is given exactly one tool, `TsCode` (or `PyCode`, if you pick Python; TypeScript is the default), and nothing else: not the file tools, not the shell, not `Await` or `Ask`, none of its engine's built-ins, and none of the tools of its MCP servers. All of those are instead functions its code calls — `await Read({ path })`, `await Edit({ … })`, `await Await({ … })`, `await Ask({ … })`, and the shell as `` await $`…` `` (see below) in TypeScript; `Read(path=…)` and the rest with keyword arguments in Python — so work that used to be a tool call per step is one program: a loop over forty files is a single call, and what comes back is what the program chose to print rather than forty results. Each function is the same tool the agent would otherwise have been given, answers with the same text, and fails as an exception (`ToolError`) the code may catch; a call on a line of its own shows the tool's answer, as a bare `sh(…)` shows a command's output, and one assigned to a variable shows nothing. Relative paths mean the same thing to the tools as to the code calling them, and a `cd` or `export` made through `Bash` has moved the code by the time the call returns. **The agent's MCP servers are objects in the code too**: `await mcp.<server>.tools()` lists what one offers, and `await mcp.<server>.call(name, { … })` — or `mcp.<server>.<name>({ … })` — calls one, returning the server's structured result when it gives one and its text otherwise. Both stdio and HTTP servers work, with the headers and secrets their definition names; a server is connected the first time code uses it. The agent's instructions list every function with its arguments and name the servers, `tools()` prints the same list from inside a cell, and a function asked what it is (`Edit.toString()`, `help(Edit)`) says how it is called. Turn it on in the agent editor (*Code only*: Off, TypeScript, Python) or with `adi-mono agents save <name> --code-only` (`--code-only=python`; `--no-code-only` gives the ordinary tools back); while it is on, the agent's own tool list and its `PyCode`/`TsCode` switches decide nothing. It runs on the Claude engines, on `process:antigravity` and on `harness:adi` — where it is also the first way an `harness:adi` agent can use MCP servers at all — on macOS and Linux; a Codex agent refuses to launch with it, because Codex keeps tools of its own that cannot be taken away. What an engine ships of its own and the platform cannot run for it, a Claude engine's web search to begin with, is not available in this mode: an agent that needs the web fetches it from code. Nothing a cell calls outlasts the cell — a command started through `Bash` is stopped at the cell's own deadline — and a background script has `sh` and `share` but no tool functions, and says so if one is called.

- **In TypeScript, `` $`…` `` is the conversation's shell.** `` await $`cd crates/app && cargo test ${filter}` `` runs a command the way the `Bash` tool does: where it ends up and what it exported or unset stay — for the code around it, for the next command, and for `Bash` itself. Whatever is interpolated is passed as data and is never run: standing bare it is one argument (an array, one per element), and inside the template's own quotes or a heredoc it is part of that text, so nothing a script computed can break out of a command and nothing needs quoting by hand; `$.raw(text)` puts a piece of command in as written. What is typed between the backticks reaches the shell as typed, backslashes included. A call resolves to the same result `sh()` gives (`.text`, `.lines`, `.json()`, `.code`) and rejects on a non-zero exit unless `.nothrow()` is added; `.quiet()`, `.timeout(ms)`, `.cwd(dir)`, `.env({…})` and `.input(text)` adjust it, and `.text()`, `.lines()` and `.json()` go straight to a value. A value that is `undefined`, or an object, is refused before anything runs — a command with a hole in it is not run. A command stopped at the cell's deadline moves nothing. For a code-only agent, `` $.background`…` `` starts a job through `Bash` and wakes the conversation when it ends. This takes the name from Bun's own `$`, which a deadline could not stop and which did not move the shell; that one is still there as `Bun.$`. `sh()` is unchanged, and Python has no such helper.

- **Agents can work in Python or TypeScript: `PyCode` and `TsCode`, two tools you switch on per agent.** Each gives a conversation an interpreter of its own that stays up between calls, so what an agent read, fetched or worked out is still in a variable on its next call — where a shell command's result is gone the moment it returns, and has to be printed into the transcript or fetched again. Inside either, `sh("…")` runs a command and hands the output back as a value; a command given as a list runs with no shell quoting to get wrong; and a command that fails stops the cell there instead of letting the next step run on its wreckage. A cell shows the value of its last expression, as a notebook does, and the output of every bare `sh(…)` line. Both stand where the conversation's shell stands: a `cd` or an `export` made in `Bash`, Python or TypeScript is where the other two start. Variables stay with their interpreter; `share('name', value)` hands a JSON-able value across — to the other language, to a background cell, and to a new interpreter after a restart — where `shared('name')` reads it. `PyCode` runs on the machine's `python3` (3.8 or newer, standard library only); `TsCode` runs on Bun, where a cell's top-level `const`, functions, classes and imports are kept and may be declared again, and a project file you edited is re-read when you import it again. **Both are off until you turn them on**, one by one: tick *Python (PyCode)* or *TypeScript (TsCode)* in the agent editor, or `adi-mono agents save <name> --pycode --tscode` (`--no-pycode`, `--no-tscode` to take one away); an agent with a tool off is not told it exists. They reach agents on a Claude engine, on `process:antigravity` and on `harness:adi`, on macOS and Linux. A Python cell that runs past its deadline is interrupted with its variables intact; JavaScript cannot be interrupted, so a TypeScript cell has the command it is waiting on stopped instead, and one that still will not end costs its interpreter — which the agent is told in as many words. A cancelled turn stops the cell it left running, and `background` runs a cell as a job that wakes the conversation when it ends, as a background `Bash` command does. An interpreter nobody has called for an hour exits (`ADI_CODE_IDLE_SECONDS` changes that), one whose conversation is deleted exits with it, and an agent that finds its interpreter gone is told so rather than left to trip over a missing variable. In a chat, a cell is shown as highlighted code above what it printed.
- **Google Antigravity is a backend: `process:antigravity` and `pty:antigravity`.** An agent can run on the Google Antigravity CLI (`agy`), on the Google login that CLI already has on the machine or on a `GEMINI_API_KEY` secret. `process:antigravity` runs it headless and gives a conversation you can answer — a reply continues the same conversation, as with `process:codex` — and it can be given the agent's MCP servers, `PyCode` and `TsCode`, and *Code only*. `pty:antigravity` is the CLI in a live terminal session; like `pty:codex` it refuses to launch an agent that lists MCP servers rather than drop them. Setting one up is one step: the setup wizard has an **Antigravity** preset that asks for a model, a mode (prefilled `auto`, because a headless `agy` denies every tool call that would need a confirmation) and, optionally, a Gemini API key — leave it blank to use the login. The agent editor offers both backends with Antigravity's own settings: model, mode (`accept-edits`, `auto`, `plan`), effort, skipping permission prompts, the terminal sandbox, an agent profile, a working directory and a settings file, and for headless runs a time limit and a switch for slash commands. The machine needs `agy` and `python3` on the `PATH` an agent runs with.
- **Copy a code block out of a chat.** A code block in a conversation has a copy button at its top-right corner — shown when you point at the block or tab into it, and always there on a touch screen. It copies the code without the block's own last line break, so a command pasted into a terminal waits for you to press Enter.
- **Middle-click a chat in the sidebar to hide it.** The same as *Hide* in the chat's right-click menu: the chat leaves the list at once, comes back with a notice if its machine refuses, and hiding the chat you have open leaves you on a new one. The middle button no longer opens a chat in a new tab; Cmd- or Ctrl-click still does.

### Fixed

- **One stuck workflow attempt no longer stops every other workflow.** An attempt was only timed out while its `bun` process was the thing that hung. When the machine's own side of a step never returned — a store call or a lock that never cleared — the one thread that runs workflow attempts waited on it for ever, and no workflow on that machine ran again until a restart. A whole attempt is now bounded at 330 seconds: past that it is recorded as crashed and retried like any other crash, and the others carry on.
- **The old panel no longer eats underscores inside a word.** In a chat or a document shown by the panel under `/extended`, `snake_case_name` or `ssl_cert_file=false` was read as emphasis: the underscores vanished and the text between them turned italic. An underscore with a letter, digit or underscore on both sides is now just an underscore; `_emphasis_` around a word and `*emphasis*` work as before.
- **adi Fleet finds your machines again after the network changes.** On iPhone and iPad the app could stay cut off after a switch between Wi-Fi and mobile data, or after a while in the background: the pages and chats of a paired machine kept failing even once the network was back, until the app was closed and opened again. It now looks for a connection again when the network changes and when it comes back to the front, a request caught in the middle of a change is answered rather than failed, and a screen that did not load asks again by itself. The fix is in adi Fleet 1.0.1.

## 1.44.0 — 2026-11-21

### Added

- **An OpenAI embedding backend finds its key in the secrets store.** A backend's `api_key_env` used to be read from the process environment only, so it worked inside agent runs — which get every global secret injected — and failed in the control panel and a plain shell. It now falls back to the global secret of the same name, so `knowledge`, `facts` or the indexer can be assigned to an `openai` backend without putting a key in any service's environment.
- **adi Fleet on iPhone and iPad is now your apps and your chats, natively.** The app opens on **Apps** — the control panel's home grid, every app on every paired machine with its own icon, one tap to open. The second tab, **Chats**, is every conversation on every paired machine in the panel's own order — what is waiting on your answer first, then what is running, then what is waiting on a wake, each with the panel's dot — and the panel's own filter (started by any user by default, by you, starred, or everything); a chat opens as a native transcript with markdown (code blocks, tables, lists), tool calls folded into one-line receipts you can open, and a composer that sends, queues behind an answer in flight, or stops it. An agent's question is answered in place, and a link an agent writes to one of the machine's own apps (`http://shop.adi/…`) opens that app over the mesh. Pairing moved to the third tab, Fleet. Attachments and voice are not in the native chat yet — **Open in the control panel** in a chat's menu opens the same conversation in the web UI.
- **Edit a message you already sent.** Hovering one of your messages in a chat shows an edit button; clicking it resets the conversation to just before that message and puts the message, with its attachments, back in the composer to reword and send again. Everything after that point is dropped — from the transcript and from the agent's own memory, so it answers as if the later turns never happened. Works for `harness:claude-sdk` and `harness:adi` conversations; the button appears once the agent has stopped answering. Files the agent changed in the dropped turns are not restored.

### Changed

- **Home and Chats open with what they showed last time.** Both pages used to start empty and fill in as each machine answered — on Chats that was half a dozen visible steps over several seconds when a paired machine was slow to reply. They now show at once the apps, the conversation list and the open conversation this browser saw last, and refresh them in the background as the machines answer. Opening Chats without a conversation in the address goes straight to the newest one, without the new-chat screen flashing first. The copy is kept in this browser only, and a first visit still loads as before.

### Fixed

- **A chat scrolls from anywhere in its pane.** A conversation's scroll area was only as wide as the messages, so turning the wheel with the pointer in the margins beside them did nothing; it now spans the pane, and the messages keep their reading width. Turning the wheel over a table, a code block or a tool's output scrolls the conversation as well — in current Chrome those boxes swallowed it, even when they had nothing to scroll themselves.

## 1.43.0 — 2026-11-17

### Security

- **A webhook trigger's hook secret no longer prints, or round-trips, anywhere.** `adi-mono triggers save --hook-secret <NAME>` names a real [[secrets|secret]] by reference instead of carrying the value in the trigger's own definition — resolved fresh on every request (that trigger's project first, then global), and refused rather than opened if the name doesn't resolve. Every output that used to echo it — `triggers save`'s confirmation line, `triggers show`/`list`, `GET /api/triggers`, and the panel's trigger editor — now shows only whether a secret is set, never the value; the panel's Hook secret field is bound to the reference's name, which isn't sensitive. The secret is also no longer exported into the fired code block's own environment, closing the one path that put it in a trigger's own log. A trigger saved before this still works with its secret inline; `adi-mono triggers migrate-hook-secret <name>` moves it into a real secret and switches the reference, without ever printing the value. A hook secret may now also be presented as an `X-ADI-Hook-Secret` header instead of a `?secret=` query parameter — a proxy or access log is far less likely to capture a header than a URL; the query form keeps working.

## 1.42.0 — 2026-11-16

### Added

- **A marketplace bundle's `project/config.toml` can set `require_project = true`**, so a publisher whose service needs its own project's directory (n8n's `N8N_USER_FOLDER`, say) can refuse an install that would otherwise leave it with none. A sibling key beside `name`/`description` in the scaffold every bundle already optionally ships, so an older client reads the rest of that file exactly as before and silently ignores the one key it has never heard of — no new manifest field, nothing for an old client to choke on. With it set, installing one element on its own with no `--project`/`--new-project` is refused rather than filed with nothing to run against; installing the whole bundle plain still works, because the bundle's own scaffold lands in the same call and answers the question. A bundle with no `project/config.toml` at all has nothing to set it in, so it behaves exactly as before. The panel's install dialog drops "Globally" from its destination choices once it knows.
- **The Event log now keeps its history.** Entries — a process diagnostic, a browser failure — persist in `events/log.db` in the active ADI store instead of living only in the tab's `sessionStorage`, so they survive a reload, a restart, or a second tab opening the same machine. Retention is 30 days or 100,000 records, whichever comes first. A new `warning` level sits between `info` and `error`. Each row can be searched by message, area, or context, filtered by severity, expanded to see its JSON context, and paged backward past the newest 100. A Claude agent session now reports an MCP server that failed to connect or needs authentication, and a failed tool result or final result, even when the turn itself finishes successfully — these used to disappear once the turn looked done. The app itself records its own API error responses (without bodies or query strings). `adi-mono logs report` and `adi-mono logs list` read and write the same store from the CLI, and `POST /api/diagnostics/report` / `POST /api/diagnostics/query` do the same over HTTP. The app, Hive/mesh logging, the channels daemon, and the LLM gateway all need an updated binary and a restart to start writing to it — nothing is restarted automatically by this release.
- **Event log can show another paired machine's diagnostics**, not just this one. The same machine picker used elsewhere in the header now sits in the Event log panel; switching it re-queries that machine's stored diagnostics instead of this machine's, and each row names the machine it came from alongside its source process. The choice is remembered per browser tab, and ids, caches, and unread state are kept separate per machine so switching back and forth doesn't mix them up. Only the selected machine is polled, every 10 seconds. A locked or unreachable machine shows a retrieval error rather than silently falling back to another machine's records, and it needs a build that serves the diagnostics API — an older build on that machine won't have anything to show.

## 1.41.0 — 2026-11-15

### Added

- **An MCP server's secret header/env value may now carry a `prefix`** — `Authorization = { secret = "TOKEN_NAME", prefix = "Bearer " }`, or the `adi-mono mcp save --header Authorization=bearer:TOKEN_NAME` shorthand, glue `Bearer ` onto the secret's resolved value at launch instead of requiring the word baked into the stored secret itself. Fixes n8n's MCP server (which needs `Authorization: Bearer <token>` but hands out a raw token) and `process:codex`'s `bearer_token_env_var` (which wants the raw token and never `Bearer <token>`) at once — both now work from the same plainly-stored secret. Backward compatible: a definition with no `prefix` resolves exactly as before.
- **ADI agents can now be given MCP servers** — an external integration (n8n's own MCP server, a SaaS product's, …) reached over the Model Context Protocol, beside ADI's own per-conversation server. Register one with `adi-mono mcp save` (an `http` URL with headers, or a `stdio` command) — a definition names any secret it needs by name and never stores its value — then attach it to an agent with `agents save --mcp <id>` or the agent editor's new MCP servers field. `harness:claude-sdk`, `pty:claude`, `process:claude`, and `process:codex` can all reach one; a backend that can't (`harness:adi`, `pty:codex`) refuses to launch an agent that lists any rather than silently dropping them.
- **A 10th marketplace element kind, `mcp`.** A bundle can now carry an MCP server definition (`mcp/<name>.toml`) alongside an agent element that attaches it (`mcp = ["name"]`), so a bundle can ship "an agent plus the external tool it needs" as one install. Installing, updating, and uninstalling an `mcp` element follow the same rules a tool or an LLM backend already does.
- **The new interface has its own Settings page.** The gear in the left navigation — the Settings tab on a phone — opens it instead of the old settings, and an "Old UI settings" button at its top still leads there for everything that has not moved yet. The machine selector in the top bar chooses whose settings you are looking at: this machine's, or a paired one's. It has two sections so far, Triggers and Secrets.
- **Settings → Triggers.** Every trigger on the machine with its state — running with its pid and uptime, listening, stopped, disabled — an on/off switch, and a page of its own: start a new one from a preset, edit its definition, fire it once or restart it, follow the tail of its log, and delete it after a confirmation. The code block is an editor with syntax highlighting for shell and TypeScript, line numbers, and Tab indentation. A webhook's relay has its own fields — the relay, the retention, an enterprise licence code — and shows the public URL to give the sender and this machine's public key, each with a copy button.
- **Settings → Secrets.** Every secret on the machine by name, scope and sign-in, with a search and a scope filter; a project's secrets are listed alongside the global ones. A value is fetched only when you reveal it — one secret at a time, hidden again after a minute — or copy it, which never shows it. Add a typed secret (masked as you type, and a multi-line key keeps its line breaks) or one from a Google or GitHub sign-in; replace a value, refresh or re-authorize a sign-in, and delete after a confirmation that names the scope.

### Changed

- Home lists the apps of the machines ticked in the top bar's machine selector — the same choice that decides whose sessions Chats shows. Its own row of machine chips, the Lock and Unlock buttons and the list of locked machines are gone; a chosen machine that is locked or cannot be reached is noted in the Event log instead.

## 1.40.0 — 2026-11-14

### Added

- **A webhook trigger can now route through a relay instead of needing an address of its own that a SaaS provider can reach.** Pick a relay — the hosted public-eu or public-us, a licensed enterprise-eu or enterprise-us, or a self-hosted URL — and the provider's webhook hits that relay's public address instead of this machine; this node polls the relay for new deliveries rather than exposing itself, and a delivery sits on the relay sealed to this node's own key, unreadable by the relay operator, until it is pulled and replayed into the trigger. The trigger editor's relay picker shows the public URL to hand to the provider, a retention field, a licence code field for the enterprise tiers, and a copy button for this node's public key; `adi-mono triggers relay-key` prints the same key from the command line, for a self-host operator's `authorized_keys`.
- A webhook trigger's code block can now see the request's HTTP headers, written to `ADI_HEADERS_FILE` the same way the body already lands in `ADI_PAYLOAD_FILE` — enough to check a provider's signature header, such as GitHub's `X-Hub-Signature-256` or Stripe's `Stripe-Signature`, before trusting the payload. A trigger fired manually or by a platform event still gets no headers file, since neither has a request to take them from.

### Changed

- The panel's Docs link and its fleet-menu help links now open docs.withadi.dev instead of this repository's own docs folder, which has been removed.

## 1.39.1 — 2026-11-11

### Changed

- The update dialog's error message for a licence-gated Enterprise channel now tells licence problems apart by their status code instead of lumping them all into "private channel, no access token": no licence set up, an expired one, a revoked or unrecognised one, and every seat already taken by another machine each get their own plain-words explanation. A plain GitHub channel's 401/403/404 still reads as the private-channel message, unchanged.

## 1.39.0 — 2026-11-11

### Changed

- Clicking the version — the chip in the workbench bar, the ⌘K menu's version row, or About's "Updates" line — always opens one update dialog now, instead of some of those clicks doing nothing. It shows the version this machine is on and what it last heard, then exactly one of: checking (live), an error in plain words (including "private channel, no access token" for an Enterprise install nobody has minted a token for), up to date, the release offer, or install progress shown in place rather than closing the dialog.

## 1.38.0 — 2026-11-11

### Added

- A machine selector sits in the top bar of every page. On Home and Chats it chooses which machines' sessions are listed; on Marketplace it picks the one machine whose catalog you browse and install into, and a package started on a paired machine opens through the mesh.
- Cancel a message that is still queued, or a task the agent is waiting on, straight from the conversation.
- An Event log in the left navigation (a tab on phones) collects failures of background refreshes, marks unread ones with a dot, and notes when a machine responds again.
- A package page can start and open the dashboard that arrived as part of a bundle, such as the VS Code launcher, instead of leaving it archived and out of reach.
- A marketplace entry can publish a `summary`: a one-line form of its description that the catalog card shows in its place.

### Changed

- A background refresh that fails no longer puts a banner over the chat list and header on every attempt; it goes to the Event log. A failure of something you did yourself still shows where you did it, and a conversation that cannot load offers Retry in place of the transcript.
- Marketplace catalog cards are a single row: the package icon, its name, and one line of summary, and the whole card opens the package page. The preview image, tags, version, and View package button have left the card; the package page still shows the gallery, keywords, version, and full description.
- The Marketplace catalog shows its package count and Refresh on one row, and drops the machine and sources line now that the top bar names the machine.

## 1.37.0 — 2026-11-07

### Added

- On a phone, the application opens the compact chat list first, with a bottom bar for Home, Chats, Marketplace, and Settings. A conversation opens full screen with a Back control that returns to the list.
- Marketplace lives in the new interface: browse and search the catalog by category, refresh it from its configured sources, and open a package page to install it into a new, existing, or global project, start or update installed copies, and remove single elements. Catalog cards show package icons and preview images.
- Chats in the sidebar can be grouped by project. Each project shows its newest three conversations with its own Load more, and the former "One list" grouping is now called "Disabled".
- Codex agents run through the Codex app server with an isolated Codex home owned by the backend, so agent runs never share sessions or writer locks with the desktop app.

### Fixed

- Resuming a Codex conversation no longer fails after a routine token refresh or a server restart. Only a genuine account or credential switch starts a new thread, and conversations started by an earlier version resume as before.
- A new chat keeps its transcript in a pending state while the agent launches instead of appearing empty.

## 1.36.3 — 2026-11-06

### Added

- Hide a chat from the sidebar's right-click menu; hiding only affects the owning machine and keeps the transcript and running session intact.
- Copy a chat's ID from a new button beside the chat title, with a confirming checkmark and a clipboard fallback on plain HTTP.
- Chats in the sidebar show a relative "last activity" time, such as "5m ago", next to the agent name.
- A new lightning "Send ASAP" button delivers a message at the next available point, including between tool rounds, instead of waiting for the current response to finish.
- Right-click a starred agent in New chat to unstar it just for yourself; an "Unstarred for me" list lets you restore the star or start a chat with it anyway, and this preference stays in your browser only.

### Changed

- New chat's agent picker now lists every agent for the selected machine, with starred ones first, instead of only starred agents plus the current one.

## 1.36.2 — 2026-11-04

### Fixed

- Restore PDF and other file attachments in the new chat interface. Choose, paste, or drag files up to 25 MB each, with document previews and links; PNG, JPEG, WebP, and GIF images retain their 5 MB limit.

## 1.36.1 — 2026-11-03

### Changed

- More compact top bar and left navigation give chats more room. Sidebar width is remembered in this browser, and a corner control hides the outer navigation while keeping the chat list visible.
- New chat puts starred agents from selected machines within easy reach. The last agent you successfully launched, including its machine, is remembered locally in your browser instead of following someone else's recent chat.

### Added

- Rename and star or unstar conversations from the chat title or the sidebar's right-click menu. Changes are saved on the conversation's own machine.

### Fixed

- Sending immediately clears the message field and shows a visible sending status. Failed sends restore an empty draft field, and messages accepted before a response error are recognized from history without being sent twice.

## 1.36.0 — 2026-11-03

### Added

- A new Home screen brings apps from this machine and paired machines into one searchable grid, with machine unlock and lock controls.
- Chats now use the new shared interface, with conversation search, machine and project filters, Markdown replies, attachments, and compact expandable tool activity.
- Home and Chats ship inside the application on every platform. Existing chat bookmarks continue to work, and Settings, Marketplace, and embedded chats remain available.

## 1.35.1 — 2026-11-03

### Changed

- **A commercial license holder may now modify ADI for its own internal use.** The licence's
  Grant of Rights gains a Commercial License Holders section: a business or organization
  holding a valid commercial license may, for its own internal use on the instances that
  license covers, modify the Licensed Work and create derivative works of it — including
  adding functionality and disabling or removing features it does not need or must exclude
  for security or compliance reasons. Modified versions remain subject to the same
  Restrictions: they may not be distributed, sublicensed or sold, bundled into a product sold
  to others, run as a service for other companies, or used to create a competing product, and
  no copyright notice, license terms or attribution in them may be removed or altered. Read
  [LICENSE](LICENSE) if you run adi commercially.

## 1.35.0 — 2026-10-31

### Added

- **A chain can now point at a reusable, ordered group of backends instead of listing
  each one by name.** An LLM backend can be a *group* — an ordered list of other backends,
  which may themselves be groups — so a failover order used by several agents lives in one
  place and changes once instead of being copied into every chain that uses it. A chain row
  that names a group expands to the group's own members, best-first, with that row's own
  overrides applied to each one. Saving a group that names itself (directly or through
  another group) or a backend that doesn't exist is refused with the full chain named;
  deleting a backend still named by a group is refused the same way a backend an agent still
  lists already was, and renaming one repoints every group that names it. (ADI-MONO-206)

### Fixed

- **A run could be declared finished before it had even started (ADI-MONO-218).** A launch opens
  its session record before the engine it names has actually been spawned, and a listing that
  landed in that gap — which the app's own poll does twice a second — used to see "not running, no
  outcome yet" and record an empty ending for it right there: no `terminal_reason`, no answer, a
  run that lasted a handful of milliseconds. Because an ending is only ever recorded once, the
  run's *real* ending then had nowhere left to go — it was never written down, never announced,
  and the launcher's own follow-up wake had already been spent on the bogus event. A run now reads
  as running for as long as it is between that record being opened and the engine's own state
  being written, however it is driven; one still stuck there a full minute after opening — most
  likely because whatever was launching it died before it got that far — is recorded honestly, as
  `launch_lost`, rather than being read as an uneventful finish.

- **An await that lost its race is no longer silently dropped (ADI-MONO-216).** `agents run`'s own
  follow-up wake, and a `background` job's own exit wake, are registered *after* the thing they
  watch is already started — so a run or job fast enough to finish first used to leave nothing to
  wake the conversation: the event had already come and gone before anything was watching for it,
  or (for a job) garbage collection mistook the one real wake for an already-covered, redundant one
  and retired it unseen. Both now get one real chance to notice what they missed — a replay of the
  event log from the exact moment the wait began, and an actual run of a job's own check before it
  is ever written off as dead — so the wake still fires, once, with what actually happened. That
  replay is anchored to an exact log position captured before the watched thing starts, not to a
  window worked backward from whenever the await happened to land in the store — otherwise an
  ordinary `Await` with no `when` filter could wake immediately on something that had already
  happened minutes or hours earlier, which is a different promise than "the next time this
  happens" and was never the intended fix.

### Changed

- **Pairing a phone to a fleet is scan-or-paste only now.** Pairing is always
  machine-mints / phone-spends in practice, so the segmented direction picker and the whole
  'invite a machine' path — mint a QR on the phone, scan it on the machine, wait while it
  connects — are gone from Fleet; a phone pairs by scanning or pasting, and the screen
  dismisses itself the moment that succeeds.
- **Unpairing a node from Fleet no longer needs a swipe.** A long-press on a node row offers
  the same Unpair action — removing the node and its Keychain password — that swiping on it
  already did. Dashboard rows also drop their explanatory subtitles ('Not shared with this
  phone yet…', 'Not running…', 'No address…') down to just icon and name; one with no address
  still reads as unavailable, just dimmed instead of captioned.

## 1.34.0 — 2026-10-29

### Added

- **Dashboards are created from templates now — plain, reviewable folders you can swap or
  self-host.** Creating a dashboard runs a named *template* (a folder with a `template.toml`
  and a command) instead of a compiled-in scaffold, so what you get is editable and
  inspectable from the start. Two ship seeded — a dependency-free `dashboard-plain` and a
  `dashboard-vite-react` — and a template is an ordinary marketplace bundle, so you can
  install more from the marketplace or point at your own bundle repo. The panel's
  dashboard-create flow and `POST /api/dashboards/create` take a template;
  `GET /api/dashboards/templates` lists them with any missing `requires` CLI. (ADI-MONO-199)

### Fixed

- **Codex-backed agents signed in with ChatGPT now survive a follow-up turn (ADI-MONO-211).**
  An await wake, a goal check, or any other follow-up message used to refuse every time with
  "cannot safely resume the Codex conversation" — the resume check only trusted codex-cli
  0.154.x, and newer installs are common; it now trusts 0.154 through 0.163, re-verified to
  behave the same across that range. A refusal now names the real reason instead of claiming
  the login changed: either an installed codex-cli outside the audited range, or an account
  plan whose workspace policy Codex fetches remotely between turns. The first turn of a
  conversation that can't be verified now logs a warning that a follow-up turn will refuse to
  resume it, rather than that only surfacing at the later turn. A conversation already stuck
  this way stays stuck — start a new one. A codex-cli newer than 0.163 is still refused until
  it has been checked and added to the range.
- **An agent whose backend chain spans runtimes now runs — a Codex row with a Claude
  fallback no longer dies on the other's arguments.** A v3 agent carries one `[arguments]`
  table, but each backend row reads it through its own runtime's argument schema, and those
  schemas were strict: a key one runtime owns (Claude's `allowed_tools`, Codex's
  `skip_git_repo_check`) read as an *unknown field* to another and aborted the run — an
  argument error, so failover did not even reroute to the next row. Each runtime now ignores
  the keys it does not own and reads only its own, so a mixed chain and its fallback just work.
  A genuine typo — a key no runtime owns — is still caught when the agent is saved.
- **Backgrounding `adi-mono agents run` no longer costs a second wake (ADI-MONO-163).** A job
  started with `Bash(background: true)` registers an await of its own, watching the job's
  process exit. When the command running inside it is itself something that starts a second,
  longer-running thing and registers a wake for *that* — as `agents run` does — the job's own
  exit-wake now has nothing left to say and is dropped once the launch's own await registers:
  the launcher merely printed an id, and the only wake worth holding is the one just registered.
- **A redundant dead-job wake no longer costs a turn to say so (ADI-MONO-163).** The GC path for
  an await whose job has already exited used to deliver a new turn whose only content was "this
  was redundant" — costing a whole turn to be told exactly that. It's now retired quietly, with
  why recorded in a small history instead of ever starting a turn over it; `adi-mono agents
  awaits list --history` surfaces it, for the one place it would otherwise be invisible.
- **Agents are told not to background `adi-mono agents run` (ADI-MONO-163).** It returns in about
  a second either way and already hands back its own await for the run it started, so
  backgrounding it only adds a second, pointless wake once the launcher process exits — now said
  plainly in the Bash tool's own description and in the agents guide.

### Changed

- **Installing a marketplace bundle now starts its services instead of leaving them
  parked.** A bundle with a hive service (the VS Code bundle's `openvscode-server`, say)
  used to install and then sit there with no visible way to run it; Install now brings its
  services up as part of the install. One that can't start — no build for this OS, a port
  already taken — is reported on its own and does not fail the install, and a never-started
  service shows an inline Start button and a running marker. `adi-mono marketplace install`
  starts by default now; pass `--no-start` (which replaces the old `--start`) to opt out.
- **Commercial use is no longer free for small organisations.** The licence used to let a
  business under $1,000,000 in revenue and under 10 employees use adi commercially — and embed it
  or run it as a service — without a licence. That band is gone: commercial use by a business of
  any size needs a commercial licence. A startup can ask for one under the ADI Startup Program
  ([withadi.dev/startups](https://withadi.dev/startups)); the Licensor decides each request at
  its discretion. Personal, educational, research and non-commercial use stay free, and a licence
  still covers one company only. Nothing in the software behaves differently — read
  [LICENSE](LICENSE).

## 1.33.0 — 2026-10-21

### Added

- **The sessions rail's filter box can now tell your own conversations apart from a paired
  teammate's.** "Only started by me" (the default) is narrowed to launches made under your own
  mesh credential; the old behaviour — any person's launch, on any merged machine — is still
  there as "Only started any user". On a machine paired with nobody the two are the same thing.

### Fixed

- **Manually starting an on-demand hive service from the control panel (`POST /api/hive/start`)
  now wakes it the same way a visit to its host would**, instead of spawning a second, unrelated
  process of its own. That process ran outside the hive's supervisor, so its `idle_stop` window
  never applied — a service manually started this way stayed up indefinitely — and nothing ever
  called `wait()` on it, so it was left as a zombie once stopped or killed. A service with no
  `proxy.host` to wake, or one that isn't on-demand, is unaffected.

- **Three more places that spawn a detached process now reap it instead of leaving a zombie
  behind**: a trigger's one-off fire (every webhook delivery and matched event, on a long-running
  install this could add up), and the control panel's `restart`/`power`/`update run` actions.
  Each spawned its process correctly but never called `wait()` on it afterwards.

- **The chat home's agent picker remembers its last pick.** Reloading the control panel used to
  always open on the root agent; now it reopens on whichever agent (and source — this machine or
  a paired node) you last picked from the dropdown, kept per browser. The picker no longer marks
  a running agent with a dot in its own option text.

## 1.32.0 — 2026-10-21

### Added

- **A chat can tell you when it goes quiet.** A bell toggle above the composer, once armed, plays a short chime and raises a desktop notification the moment the open conversation stops — whether it finished or paused to ask you something. The setting is per-browser, and the click that arms it is what unlocks the notification and the sound.
- **A sidebar for the chat.** `<adi-chat>` gains a persistent conversation rail beside the transcript, in place of the old full-screen list swap, so you can switch conversations without leaving the one you are reading. It collapses on a narrow layout, with a manual toggle.

### Changed

- **The mesh follows your machine across networks.** Change Wi-Fi or move networks and a peer connection no longer gets stuck on the relay (slow) until you restart ADI: your address is re-published and a direct, hole-punched connection is re-established on its own within seconds of the move (with a 10-minute sweep as a backstop). Transfers already in flight are not interrupted.
- **The macOS control panel now opens over `https://app.adi`**, trusting the front door's own local certificate — so it works before you have trusted that certificate system-wide.

### Fixed

- **A goal tied to a run that can never answer is now given up, not nudged forever.** When a conversation's engine failed to start, the goal check used to retry on a 30-second loop indefinitely; it now recognises that case and gives the goal up once.

## 1.31.0 — 2026-10-16

### Added

- **First-party usage events, on by default.** ADI now sends a fixed, published list of
  install-level events — the first start, the setup wizard's Save, agent runs in the first week,
  once a day while it runs, and a few more — to a collector we run ourselves
  (`relay.withadi.dev`), each carrying a random install id, the ADI version, the operating
  system and its architecture. Never a prompt, an answer, a file, a path, a project or agent
  name, or a secret — the full field list for every event is published. Turn it off from
  Settings → Usage events, with `adi-mono analytics disable`, or by setting `DO_NOT_TRACK=1`
  (or `ADI_ANALYTICS=0`) in the environment; `adi-mono analytics status`/`id`/`forget` round out
  the CLI.

## 1.30.0 — 2026-10-15

### Added

- **Clicking a workflow now opens its own page, with tabs for Input shape, Output shape, Code,
  Run manually and Runs.** It replaces the inline expand on the list: the header names the
  workflow, its scope (Global or the project it's filed under, linking back to wherever you came
  from), its enabled toggle and any describe error. Input/Output shape and Code are read-only,
  in the same highlighted frame the old inline expand used. Run manually pre-fills a JSON
  skeleton from the workflow's own input schema (respecting any `default`/`examples` it
  declares), validates the box before posting, and then shows the started run's step timeline
  live, polling until it settles. Runs keeps the existing runs list, timeline and rewind. Every
  tab deep-links (`/extended/workflows/<id>?tab=…`) and survives a reload or Back/Forward, the
  same way the agent editor's own page does.

- **Workflows are in the explorer's sidebar, and a project has its own Workflows section.** The
  global `/workflows` page was reachable only from ⌘K before; it now lists under Global beside
  Secrets and Triggers, and each row says `Global` or the project it's filed under. A project's
  detail page gets its own Workflows section (same expand/enable/run-now/rewind behaviour),
  narrowed to that project's own `projects/<id>/workflows/*.ts` files. Expanding a row now also
  shows the file's own TypeScript source, read-only and syntax-highlighted, with an **Open in
  editor** action that jumps to the store-file editor for the real thing — including when the
  file fails to describe, which is exactly when reading it by eye matters most.

- **`adi-workflows`**, a system tool for running and inspecting workflows from an agent's own
  `.bin` (list/show/run/runs/rewind/enable/disable), alongside `adi-tasks`, `adi-agents` and the
  rest.

### Changed

- **A built-in guide you haven't edited now refreshes itself when a newer ADI ships a newer
  version**, instead of staying frozen at whatever was seeded the day it first appeared (agents.md
  was stale for everyone, and the README index was missing `channels.md`/`workflows.md` on
  installs seeded before those shipped). A guide you've edited is left alone — the new version is
  written beside it as `<file>.new` for you to merge by hand.

- **`guides/dashboards.md` now says dashboards are lazy by default.** A freshly scaffolded
  dashboard leases both its ports immediately, but the bun services themselves only start on the
  first request and idle-stop an hour after the last one — a leased port was never proof a
  process was running. The guide now points at `adi-dashboards.log` to check, and documents
  `start: always` on the dashboard's own `.adi/hive.yaml` for pinning it up, needed when
  something other than this install's front door or mesh gateway proxies to its ports.

- **The control panel's first load is ~6x smaller over the wire.** Its webapp bundle (wasm + JS
  + CSS) is now precompressed at build time (brotli, falling back to gzip, then identity) and
  served with the matching `Content-Encoding`, rather than always sending raw bytes regardless
  of what the browser's `Accept-Encoding` offered. On the current bundle: 15.0 MB raw becomes
  2.6 MB over brotli (4.5 MB over gzip). A release build's wasm is also now reliably optimized
  with `wasm-opt` — it already ran via Trunk's own default, just silently and from whatever
  binaryen version it happened to auto-download; it's now a pinned, explicit version, and
  `scripts/build-app.sh` fails with an install pointer rather than ever shipping an
  unoptimised build if the tool is missing.

### Fixed

- **`adi-mono workflows llm` and `adi-mono facts llm` with no further argument now print the
  model-facing help and exit 0**, instead of clap's bare usage for the `llm` subcommand and exit
  2. `llm help` still works the same way it always did.

- **A non-release install's control panel no longer refuses every request that arrives over the
  ADI mesh.** The mesh gateway always forwards a browser's original `<service>.<node>.n.adi`
  Host, whatever flavour answers it; the dev panel only recognized its own `.adi-dev` names and
  loopback, so it 403'd every `/api/*` call and websocket upgrade reached through the mesh. The
  fleet zone is now accepted in every flavour, not only when the install's domain happens to be
  `adi`.

## 1.29.0 — 2026-10-14

### Added

- **Workflows: a TypeScript file per workflow, with checkpoints that make a crash or a restart
  resume exactly where it left off, never from the top.** `workflows/*.ts` (global) or
  `projects/<id>/workflows/*.ts` export a schedule/event/manual starter, optional zod `input`/
  `output` shapes, and a `workflow(async (ctx, input) => ...)` body. Every `ctx.*` call —
  `ctx.task`, `ctx.run` (a child workflow), `ctx.step`, `ctx.waitFor`, `ctx.sleep`, `ctx.ask` — is
  a checkpoint, saved under a required, unique `key`; a crashed `bun` attempt (OOM, a segfault, a
  watchdog) is retried with backoff rather than failed outright, up to 3 crashes in a row. New
  `adi-mono workflows list/show/run/runs/rewind/enable/disable`, and a `/workflows` panel page: a
  list, a run's timeline of saved steps with their in/out data, and a "Rewind to here" button. A
  workflow a draft agent writes is saved disabled until a human turns it on; `run`/"Run now"
  always works regardless. `adi-mono workflows llm help` teaches an agent the rules (unique keys,
  no `Date.now()`/randomness outside `ctx.step`, idempotent effects). See `guides/workflows.md`.
  The first real workflow, `proof-post`, drafts and posts to adi-launch with a human review step;
  on dev its publish step is a dry-run stub.
- **Schedules.** A workflow's `schedule(cron, tz)` starter fires on a computed due slot in the
  given IANA timezone (DST-aware) — nothing is polled or pre-computed ahead of time. A missed
  slot after downtime fires once by default (`catchUp: "fire"`), or is dropped entirely
  (`catchUp: "skip"`); a brand-new schedule never retroactively fires today's already-passed slot.
- **Tasks are dispatched to agents automatically.** An agent opts in with
  `adi-mono agents save <name> --dispatch` (or the "Dispatch" toggle on its editor page); once
  opted in, a ready task assigned to it by name launches a run by itself, retried with backoff on
  a launch failure, and raised to you as an Ask (retry once / reassign / archive) once it's
  genuinely stuck. A task assigned to a person is never auto-dispatched — it shows up on the Tasks
  panel's "Needs your input" section instead, with a form rendered from the task's own
  `output_schema`.
- `adi-mono tasks complete <id> --result <json>` (or `--result-file <path>`), validated against
  the task's `output_schema` — it refuses with the exact path of the mismatch rather than
  accepting a bad result. `adi-mono tasks give-up <id> --reason <text>` for a task that genuinely
  can't be done. `adi-mono tasks show` now prints the input, the required output shape, and the
  exact finish/give-up commands to run.

### Changed

- **Tasks moved off `tasks.json` onto SQLite** (`tasks.db`, same module dir). The CLI and API
  contract are unchanged; existing tasks keep their ids. A one-time migration runs automatically
  on first use and backs up the old file alongside it as `tasks.json.bak`, never deleting it.
- **Agent-run events, and everything else platform-wide, now live in one durable, append-only
  event log** (its own SQLite store, a monotonic sequence number, a cursor per subscriber) instead
  of the old `sessions.db`-only bookkeeping. A producer writes its event in the same transaction
  as the state change it describes (an outbox), so an event is never emitted for a change that
  then fails to commit, or lost to a crash between the two. Delivery is at-least-once with
  idempotency keys, so a subscriber that was down catches up from its own cursor rather than
  missing anything or double-applying it. Retention is roughly 30 days, and never cut short of
  whichever subscriber's cursor is furthest behind.
- `adi-mono agents run <name> "<task>"` now takes the task positionally, same as `-m`/`--message`
  (giving both is refused). Omitting it entirely still sends the placeholder task `"run"` to a
  process/harness backend, now with a one-line stderr notice, since forgetting `-m` used to send
  that word silently.
- `adi-mono knowledge search --full` prints each hit's full note body under its result line.
  `adi-mono knowledge get <base> <id>...` now takes several ids in one call, printing each note in
  turn (an array with `--json` and more than one id; a single id's output is unchanged).
- `adi-mono agents list` takes an optional `[FILTER]` (substring match on the name) plus
  `--project <id>` and `--tag <tag>`; the summary line now reads "4 of 85 agents" when a filter
  narrowed the list.

## 1.28.1 — 2026-10-11

### Changed

- **The chat's voice agent now talks _about_ the chat, not just into it.** Press the mic in a
  conversation and you can ask what the latest messages say, or have it summarize or explain — it
  answers out loud from the last several messages of that chat. It sends a reply only when you
  actually ask it to ("reply …", "tell them …") rather than rushing one out, and it is offered
  in the box that starts a conversation too, not only an open conversation's reply box. A call
  that fails now says why on the mic button — for example "no credits remaining" — instead of
  doing nothing.

## 1.28.0 — 2026-10-11

### Added

- **Talk to a voice agent to write your reply.** The microphone in a chat's composer now does
  more than dictate. Press it and you are in a real-time voice conversation with OpenAI: it asks
  what it needs to know, works out the message with you, and sends it to the conversation once the
  two of you have settled it — all by voice, with the recent transcript for context. Plain
  dictation is still a click away: the caret beside the microphone chooses between the voice agent
  and the transcription engines, and in a chat the voice agent is the default. Set a
  `VOICE_AGENT_OPENAI_API_KEY` secret to turn it on (it talks through OpenAI's `gpt-realtime`); the
  key never leaves your machine — the browser is handed only a short-lived one for each call.

## 1.27.2 — 2026-10-07

### Fixed

- **The control panel opens much faster, and a page you return to paints at once.** Over plain
  `http://app.adi` (no service worker there) the 14 MB wasm bundle was served `no-store`, so every
  open downloaded and compiled it from scratch. Files whose names carry their own content hash are
  now cached for a year; `index.html`, which names them, is still never cached, so a new build
  still loads straight away. The live channel also used to drop a page's data the moment nobody
  was looking at it, which made every return a cold read. On a machine busy with disk, the
  Analytics charts sat empty for anywhere from 85 ms to over 20 s waiting on the full run history.
  The last answer is now kept for up to ten minutes and sent the moment the page subscribes,
  followed by a fresh one as soon as it is read. Nothing is recomputed while nobody is watching.

## 1.27.1 — 2026-10-03

### Fixed

- **The release build compiles again.** `turn_marker()` in adi-webapp-api didn't cover the
  `Woke::Dead` variant added alongside it, failing with `E0004` on macOS, Linux and Windows and
  publishing nothing for `v1.27.0`. The match now covers it.
- `v1.27.0`'s release workflow never published anything, so 1.27.1 is the first release to carry
  1.27.0's changes, in addition to the fix above.

## 1.27.0 — 2026-10-03

### Fixed

- **A run that finishes a turn still waiting on something no longer leaves its launcher blind.**
  A run that ended a turn holding a pending await, a queued message, or an unanswered question —
  `waiting`, not `finished` — now publishes its own `adi.agents.run.idle` event, once per turn it
  stays that way, carrying what it is waiting on. Launching an agent's automatic wake now matches
  this alongside the run finishing or asking a question, so a run parked on an await that can never
  fire is heard about rather than sitting unnoticed until someone goes looking. A background job's
  own hand-written check that still names it after it has already exited is now retired on its own
  (its wake was redundant from the moment the job ended), and the `Await` tool refuses a new check
  written the same way, pointing at the job's own wake instead.
- **A run's session log keeps every turn.** It used to be overwritten at the start of each new
  turn, so only the last one survived; earlier turns are now moved aside to their own file
  (`<run>.<unix-ms>.log`) before the next turn starts, and every turn's own log is now bookended
  with its wall-clock start and end.
- **A run's reported duration is wall clock again.** `adi.agents.run.finished`, `adi-mono agents
  runs`, and the panel's run data used to show only the engine's own figure for its last turn —
  understating a run that spent most of its life waiting between turns by whatever multiple the
  wait was. `duration_ms` is now `finished_at - started_at`; the engine's own figure moved to a new
  `active_ms` field.
- **The code index could lose or corrupt data if indexing crashed mid-file.** A database write
  that failed partway through a file's update, or a crash between writing the symbol tables and
  the vector index, used to leave old rows removed without their replacements landing, or a
  vector file out of step with what SQLite recorded. A file's symbols, pending references, and
  vector-update journal now share one savepoint that rolls back whole on failure; vector writes
  are journaled and replayed only after their SQLite transaction commits, written to a temporary
  file and synced in; and opening the index repairs anything an interrupted run left outstanding,
  so a retry picks the file up cleanly instead of compounding the damage.
- **Reference resolution could link a call to any same-named declaration in the project, and
  missed real TypeScript exports.** Matching names alone, with no notion of where a reference was
  written, could draw an edge to the wrong symbol; resolution now prefers the nearest lexical
  scope and respects qualified names, leaving a genuinely ambiguous reference unresolved rather
  than guessing (falling back to a unique project-level name only when nothing lexical covers
  it). TypeScript indexing also now covers callable class fields, bindings wrapped in `as` or
  `satisfies`, and export visibility for direct exports, same-file aliases, and default exports.

### Changed

- `adi-mono agents runs <agent>` now takes the agent name positionally, same as `--agent`.
- `adi-mono knowledge search --top N` is now accepted as an alias for `--limit`, matching
  `adi-facts search --top`.

## 1.26.0 — 2026-10-02

### Added

- **Channels: talk to an agent from Telegram or Slack.** `/settings/channels` → a service's card
  → **Connect**: pick an agent and who may talk, then link a chat (Telegram: `t.me/<bot>?start=…`,
  or add the bot to a group) or workspace ("Add to Slack"). The agent's run answers back in the
  same chat automatically, and `adi-mono channels connect/list/route/allow/disconnect` does the
  same from a shell. Linking a chat/workspace already connected to another ADI is refused, not
  silently reassigned.

## 1.25.0 — 2026-09-30

### Added

- **The new UI preview (`?new-ui=1`) gets more:**
  - the home screen gets an editing mode — drag apps and widgets between machines, resize a
    widget (small/medium/large/half the screen), remove anything, show what's hidden, or reset;
    entered by right-clicking the wallpaper or a tile, or ⌘K → *Edit home screen*, left with Done,
    Escape or a click on the wallpaper; kept per device;
  - a website can be added to the home screen by hand — right-click the wallpaper (or ⌘K) → *Add
    website…*, type the address as its machine calls it (`app.nosh1.adi`) and pick the machine, or
    paste a fleet address and the machine is picked for you; a name typed without its zone gets
    `.adi` appended, and only a pasted `https://` address, `localhost`, an IP or a `host:port` is
    taken as a real address; a paired machine is asked for the grant first; kept per device,
    arranged and removed like any other tile;
  - the chat window's picker now goes agent → its conversations → one conversation, with a way
    back, filtered the same way the old chat's is (starred and current first, root first, ● for
    running); right-click a conversation for *Open in new window* to pin a second chat window in
    the island, or an app tile for *Open* / *Open in new window* for a second window on the same
    app; a reload lands the window back on whichever conversation (or list) it was showing;
  - every chat window is now its own address — `/chat`, `/chat/<agent>`, `/chat/<agent>/<run>`, or
    `@<node>/` first for a paired machine's — so it comes back from the same place on reload, and
    a pasted chat address opens straight to it; *Open in new window* always opens a new window at
    that link, the island's *New window* a clean `/chat`;
  - the chat picker now lists every unlocked paired machine's agents too, grouped with "on
    <machine>" beside them; everything for one of them goes through that machine's pairing, and a
    pinned window for one carries the machine in its address (`/chat/<node>/<agent>/<run>`);
  - every island item now answers a right-click: Settings and Chat get *Open* / *Close window*, an
    open window's own item gets *New window* (a second window on the same app, or another chat
    with pickers of its own) and *Close window*; the browser's own context menu never shows over
    the island, whose menu opens upward when the island sits on the lower half of the screen;
  - the chat gets a goal bar (*Set a goal*, reword, *Met*, *Give up*), the composer a tray and
    paperclip for pasted, dropped or picked files (uploaded and sent by id), and a tools slot
    where a new dictation button transcribes into it, using either the browser's own recogniser or
    a server engine;
  - a widget can now ask for a chat window of its own: posting `{type: 'adi:open-chat', node,
    agent, run, title}` from its frame opens one at that conversation.
- **Chat home has a per-browser switch to the HTML chat.** `?chat-elements=1`, or ⌘K → *Use the
  HTML chat*, draws the open conversation with the new `<adi-chat>` element instead of the Leptos
  transcript; the sessions rail, right panel, home composer and terminal agents are unchanged. Off
  by default.

### Fixed

- Trunk's dev server now sends `Cache-Control: no-cache` for the panel's plain-JS element scripts
  (`/elements/*.js`). A browser could keep reusing a stale copy of that unhashed module graph from
  its heuristic cache, so a newly added element such as `<adi-chat>` never registered and the chat
  drew as nothing.

## 1.24.1 — 2026-09-28

### Fixed

- The sessions rail's "Only starred" and "Only started by me" filters now page correctly. The
  filter is applied on the server before the list is cut to a page, so a narrowed view shows a
  full page of matching conversations instead of a handful with the rest stranded behind
  "Load more", and the "N older" count reflects what the filter actually matched.

## 1.24.0 — 2026-09-28

### Added

- **A preview of the new panel, opt-in per browser.** Open `http://app.adi/?new-ui=1`, or the
  *New UI* door on the chat's right rail, and the root page becomes a desktop instead of the chat;
  `?new-ui=0` or ⌘K → *Turn off new UI* puts the chat back. Nothing changes for anyone who does not
  turn it on. What it has so far:
  - a wallpaper — presets, your own colours, or an image with a blur — in light and dark, picked in
    a Settings window and kept on that device;
  - a thin top bar with the adi mark (*About adi*), your paired devices and how many are active,
    whether the panel's live channel and the internet are up, and the time and date, which open
    your calendar app;
  - a floating island — a dock — on whichever edge you put it, with Search, Settings and Chat, and
    a button for every app you have open;
  - your apps as an iOS-style home screen: this machine's dashboards, then each paired machine's
    under its name, each with its favicon or the first letter of its name. An app opens in a
    window of its own — a small browser with reload, its address and *Open in new tab*; an app
    another machine has not let you open yet asks for access from its tile;
  - windows that move, resize from any edge, fill the screen on a double-click of the title bar,
    and snap to a half, a quarter or the whole screen when dragged to an edge or corner;
  - a Chat window with any of your agents, and a Raycast-style ⌘K palette of its own;
  - a page per paired device: whether it answers now, what each side may reach, and ways to stop
    either direction or unpair.
- **`GET /api/fleet/reach`** dials every paired machine and says whether it answers right now, and
  each device in `GET /api/fleet` carries `last_reached` — when a dial from here last got an
  answer.

### Fixed

- The chat's sessions rail no longer rebuilds every row a conversation passes on its way to the
  top when it gets a new message, so the rail stays smooth with many sessions open.

## 1.23.0 — 2026-09-26

### Added

- **Which agent may launch which is now something the operator decides (ADI-MONO-113).** An agent
  definition gets a `can_spawn` field — an exact name, a glob (`dr-*`), `project:<id>`, or `*` —
  naming the agents its own runs may launch; empty (the default) means none. Enforced wherever a
  launch names `launched_by: agent:<name>` — the CLI, `POST /api/agents/run`, and every tool built
  on them — and never bypassed by `--force`. Only a human may set or change it, on any agent's
  definition including the one making the save. `agents show` prints it both ways: what an agent
  can launch, and (computed, never stored) who can launch it. New `agents spawn-policy` /
  `POST /api/agents/spawn-policy` switch between `observe` (the default — nothing is refused, but
  every would-be refusal is logged and published as `adi.agents.spawn.refused`) and `enforce`.
- **The spawn allowlist gets a panel (ADI-MONO-114).** The Agents page carries an Observe/Enforce
  switch beside the run counters, and under it a "Would have been refused" list — every recorded
  agent-to-agent launch whose target does not match the caller's *current* `can_spawn`, derived
  live from session history rather than stored, so a row disappears the moment it is allowed. Each
  row has a one-click Allow. Every agent with a non-empty `can_spawn` now carries a small "launches
  N" (or "launches \*") marker in the list, and the edit page's free-text `can_spawn` box is now a
  real editor: rules as removable chips, each showing how many currently-registered agents it
  matches; add one by picking an existing agent or a project, or typing a pattern. "Can be launched
  by" is now editable from the target's own page too — an exact-name rule can be added or removed
  there; one reached only through a pattern points at the caller's own page instead. New
  `POST /api/agents/spawn-rule` adds or removes a single rule without touching the rest of an
  agent's definition, for exactly this one-field kind of write.
- **The panel can show you what it redraws.** `⌘K` → **Show rerenders** outlines every part of the
  page the moment the DOM changes, fading out over a second: a solid, tinted box where a section
  was rebuilt, a dashed one where a piece of text or an attribute was updated in place, coloured
  from blue to red by how often the same element keeps changing. A screen that redraws a whole list
  on every poll, when only one value moved, is now visible at a glance. Off by default; the choice
  is remembered per browser, a badge says it is on, and **Hide rerenders** turns it off again. On
  the control panel and the chat home alike.

### Changed

- **`adi-mono agents list` is one line per agent.** Each row is the agent's name, its runtime, its
  project and a ★ if it is starred — the whole roster fits on a screen instead of running to several
  hundred lines. The chain, tools, secrets, memory, env, path and tags that every agent used to
  print here are now only in `adi-mono agents show <name>`, which is unchanged. `--json` still
  returns every agent's full definition, so scripts reading it are unaffected.

## 1.22.0 — 2026-09-24

### Changed

- **A run that stopped to wait on something is no longer reported as finished.** A turn ending is
  not the same as a run ending: a pending `Await` (a background job registers one the same way), a
  message queued behind the last turn, or an unanswered question all mean the conversation is going
  to move again on its own. `adi.agents.run.finished` and the wake `agents run` registers for you
  now wait for the run to actually settle before firing — previously they fired the moment the turn
  merely ended, so a launcher (an agent that started another, or `agents runs --agent`) could read a
  run as "done" while a background build it kicked off was still running. `GET /api/agents`,
  `POST /api/agents/run/peek` and `agents runs` now say so directly with a `state` of `running` /
  `waiting` / `finished` alongside the existing `running` flag.
- **A run can hand over an interim report on purpose.** The new `Report` tool lets a run tell
  whoever launched it something — "phase 1 done, starting phase 2" — without waiting for the run
  itself to end, or for anything it still has pending. It publishes `adi.agents.run.reported`; the
  wake `agents run` registers for you fires on it too, alongside the run finishing for real and the
  run stopping to ask a person something.

### Added

- **Agent definitions now record who created them, and the Agents page — plus its pickers — gets a
  Mine/All filter.** Each agent's `created_by` is set once, on creation, to human, automation, or
  `agent:<name>`, and left alone by later edits, the same rule already used for `version`; existing
  agents are left blank since there's no way to know. Mine (the default) means human or blank
  rather than only human, since a blank author is what nearly every agent that already exists has —
  a starred agent stays visible under Mine regardless of who made it, and any row shown despite not
  being "mine" carries a "by <name>" marker. `agents list`/`agents show` and `GET /api/agents`
  report the same field.

### Fixed

- **A pty session's live view, a headless chat's transcript, and a workspace terminal or
  hook/trigger log panel no longer rebuild themselves on every poll.** Each used to reread and
  redraw its whole pane once a second for as long as the run or log it was watching kept producing
  output — visibly flashing and resetting scroll to the top while you were reading it. Each now
  only adds the new output as it lands, and the pane stays pinned to the bottom if you were already
  there when it arrived; scroll away and it leaves you exactly where you are.

## 1.21.0 — 2026-09-22

### Changed

- **A headless Codex agent is now a conversation, not a one-shot run.** `process:codex` keeps the
  thread id created by its first answer and resumes that same Codex thread for every reply. The
  Agents page now opens these runs as chats with a reply box, just like `harness:claude-sdk`.
  Missing or credential-ambiguous thread state is reported instead of silently starting or resuming
  a conversation with the wrong memory.

## 1.20.0 — 2026-09-21

### Changed

- **A hidden chat stays out of the sessions rail for good, and Load more works one machine at a
  time.** Hiding a chat used to still send it to the browser, filtered out on arrival — a paired
  node running an older build could still show it. Hidden chats are now left out server-side (a
  question still waiting on you rides free either way, wherever it would already show). The rail's
  "Show N more" under a long band is gone along with the fixed screenful it used to divide between
  bands — a band simply draws every chat it holds. With several machines merged, the rail is now
  one block per machine sharing the column's height equally, each scrolling and paging on its own;
  click a block's header to fold it to just that line and give its share back to the rest, and
  again to open it back up.

### Added

- **⌘⌫ (or Ctrl+Backspace) hides the open chat, then moves on to another one, and Shift+↑ /
  Shift+↓ step through the rail without hiding anything.** Struck anywhere on the Agents page but a
  text field, ⌘⌫ puts away whichever conversation is open in the centre pane — the same as the
  sessions rail's own right-click Hide — and moves on to another chat rather than leaving the pane
  empty: ordinarily the one drawn just after it, or, when the one just hidden was the last chat in
  the rail, the one drawn just before it instead — asking the rail for its next page first, the same
  a Load more click would, and landing on whatever that brings in when there was more to have.
  Struck again on one already hidden it just brings it back, without moving on. The rail's
  Hide/Unhide item shows the key beside it when it's the conversation on screen. In the composer it
  still means "delete to the start of the line", as on every other text field. Shift+↑ / Shift+↓
  step the centre pane to the chat drawn just above or below the one open, in the same order; neither
  key wraps, so Shift+↑ on the first chat does nothing — but Shift+↓ on the last one asks for the
  rail's next page instead of stopping, and lands on the chat it brings in once it arrives.

### Fixed

- **The sessions rail's head no longer scrolls away.** "Sessions", the source picker, the filter
  and the New button used to move with the list under them, so on a fleet with enough chats to fill
  the rail, scrolling down took the New button and the filters out of reach until you scrolled back
  to the top. The head now stays put and only the list of chats scrolls under it — on a narrow
  viewport, where the same column is a drawer, the head is pinned there too.

## 1.19.0 — 2026-09-21

### Changed

- **A fresh install no longer starts the mesh daemon on its own.** `adi-app` used to autostart the
  in-process mesh daemon unconditionally on every boot; `mesh.toml` now carries an `enabled` flag,
  and a fresh machine resolves it to off, so a new install dials out to no peer and answers no
  `*.n.adi` host until it's turned on. An install that already looks used — a paired node, an
  authorized peer, an exposed port, or a forward of its own — resolves to on instead and keeps
  running exactly as it always did; either way that resolution is written down the first time it
  runs, so it never re-runs once decided. Joining a fleet turns the mesh on, from the panel's paste
  field or `adi-mono mesh join`, since asking to join is consent to run it. Turning it on or off by
  hand: the Mesh page's Start/Stop buttons, or the new `adi-mono mesh enable` / `disable` / `status`
  (all with `--json`) from a shell.

## 1.18.0 — 2026-09-19

### Added

- **A file or picture attached during a chat can now upload to a node, not just this machine.**
  Attaching one while driving an agent on another machine used to be refused outright — the
  forwarder that carries every other agent call wraps the body as JSON, which a PNG cannot go
  through — with a sentence naming the node instead of the file landing anywhere. The forwarder
  now carries that one write with its own `Content-Type` and filename instead of wrapping it, so
  the bytes reach the node the run is actually on. The browser still only ever talks to this
  machine's own origin; the request to the node goes server-to-server, over the mesh.

### Changed

- **The sessions rail is grouped by machine, and each row now says its own state.** The "Group by
  Activity" option from 1.17.0 is gone: a state — amber "your answer" when a conversation is
  stopped on you, an orange dot and "working" while a turn is in flight, a grey dot and "coming
  back" when it is holding a wake, nothing at all once it is done — now sits on the row itself,
  between the agent's name and the age, so a heading no longer has to carry it. Grouping is either
  **Machine** (the default: one band per selected source, this machine first) or **One list** with
  no headings at all; a single machine's rail drops its heading too, so an unpaired machine looks
  exactly as it always did, minus the old activity headings. A browser that had the old Activity
  preference saved now reads as One list.

- **The sessions rail prints a full screen regardless of how many machines are merged into it, and
  fetches only what it can show.** Each band used to stop at five rows no matter what else was on
  screen, so one machine's rail showed five of its seven chats while four merged machines showed
  twenty; the rail's fifteen rows are now dealt between whichever bands are actually drawn, never
  below five each, so fewer bands means longer bands rather than a half-empty rail. Fetching
  changed to match: every source used to be asked for its own hundred sessions, so a four-machine
  rail pulled four hundred over the live channel for nothing; each ticked source now gets a fair
  share of that hundred instead, re-dealt whenever a source is ticked or unticked. **Load more**
  now widens the whole rail's page and counts every selected source's total, so a node with a
  hundred older sessions no longer hides the button.

- **A mutation that worked is no longer announced twice.** Saving, deleting, granting, starting or
  stopping something used to change the page and then print a green line under it that nothing
  ever dismissed — most visibly, launching a chat printed the run's pid and log path over the live
  conversation view that had just opened for it. That green line is gone; the page changing is the
  report, and a form's earlier error clears the moment the retried save lands. A handful of
  outcomes the new state doesn't say for itself still get a plain-ink line — a dashboard waiting on
  its ports, where a transfer landed, a review's evidence file, a node with no dashboards, what a
  rename re-filed — but none of them are green any more.

## 1.17.0 — 2026-09-18

### Added

- **The sessions rail can be grouped by machine.** With several machines merged into one rail, their
  conversations used to interleave by recency, so finding the one you wanted meant reading every
  row's meta line to see whose it was. The Sessions head's filter menu now has a **Group by**
  section: *Activity* — the bands the rail has always drawn, waiting on you, running, awaiting,
  starred, recent — or *Machine*, one band per source with this machine first and each paired node
  after it. Inside a machine the order is the same one Activity uses, so what is stopped on you is
  still the first thing under every heading, and the rows stop repeating the machine's name now that
  the heading above them says it. **Start a chat with** groups itself the same way — one heading per
  machine in the list, and the chosen agent's machine named beside it, so two machines running an
  agent of the same name are no longer told apart by guesswork. Both appear only once you have more
  than one source ticked; a single machine's panel is unchanged. The choice is remembered.

- **A backend can be tested before you trust it.** Both backend editors have a **Test** button that
  sends the form exactly as it stands — a draft nobody has saved yet included — and answers inline:
  a green pill for a real reply, or the provider's own words when it refuses. For an LLM backend the
  test reaches every runtime a backend can name, vendor CLIs included, rather than the one shape the
  background sweep knew how to ask; for an embedding backend it embeds one string and checks the
  width against what the manifest declares, because a wrong width poisons every knowledge base that
  trusts it instead of failing loudly on its own. It is a real, billed request, and the button says
  so. From a terminal: `adi-mono llm test <id>` and `adi-mono embeddings test <id>`.

- **The setup wizard reconfigures any agent, not just the first one.** Reconfigure is now a row
  action on the Agents page, and the wizard opens on whichever agent you picked, names it throughout,
  and leaves its tools exactly as they were — only the root agent still gets every store tool unioned
  in. Every pass opens on a welcome screen, and a reconfigure's own has a Cancel back to the chat.

- **Settings has a landing page.** `/extended/settings` lists the seven settings pages — Hive, Ports
  manager, Mesh, Fleet, LLM backends, Embedding backends, Shared assets — each with its icon and a
  line saying what it is for, and it has a row in the ⌘K menu. Before this, the seven were reachable
  only from the explorer, by somebody who already knew they were there.

- **The docs have a concepts layer**: a short page each for projects, agents, tools, tasks, triggers,
  secrets, the database, ports, DNS and the front door, dashboards, fleet and mesh, with a one-screen
  map of the whole set in front of them and the sidebar reordered into reading order.

### Changed

- **A band of the sessions rail shows five rows and offers the rest.** A machine that has been
  working for a week answers with hundreds of conversations, and "Recent 75" meant seventy-five rows
  to scroll past to reach anything below them. Each band now stops at five with **Show N more** under
  it — the heading still counts the whole band, so nothing is hidden without the rail saying how
  much, and nothing is fetched when you press it, since those rows are already loaded. ⌘1…⌘9 follow
  what is on screen, so opening a band out renumbers the rail. The chats stopped waiting on your
  answer are the one list that deliberately runs past the cap.

- **Installing adi on Linux is an install, not a fleet-pairing ritual.** `install.sh` no longer wants
  an invite token: standalone is the default and `--pair TOKEN` joins a fleet when you actually mean
  to. It prompts only on an interactive run with no flags, links `adi-mono` into `/usr/local/bin`,
  and ends on the panel's own URL rather than a pointer to a README. The front door is no longer
  installed or started behind your back — that stays an explicit `dns install-route` — and when
  something else already holds port 80, the installer now names the occupant and refuses cleanly
  instead of leaving a service that can only crash-loop.

- **When a model returns nothing usable, the chat says what happened.** An empty or malformed reply,
  and a request the provider rejected, used to end as raw upstream JSON pasted into the answer, or as
  nothing at all. Both now read as one sentence you can act on — a context window too small for the
  agent says exactly that — followed by the provider, the model, the endpoint, the round, the finish
  reason and the raw body, credentials scrubbed, with the untruncated copy kept beside the session's
  log for an issue report.

### Fixed

- **The Hive settings page shows the front door again.** A stock install has the generated front-door
  configuration rather than a hand-written `hive.yaml`, and the page only ever read the hand-written
  one — so on a fresh machine with no projects or dashboards it was a blank page with nothing saying
  why. It now resolves the front door the way the rest of the system does, and says plainly that the
  group is read-only: adi rewrites that file on every start and every pairing, so an edit there would
  be discarded without a word.

## 1.16.1 — 2026-09-15

### Fixed

- **One dead nameserver no longer takes the whole mesh down.** On a machine whose primary DNS
  server has stopped answering — most often a VPN's, which macOS keeps reporting as reachable —
  every fleet node went dark at once: each tile a 502 reading "the mesh gateway could not reach
  <node>", advising you to check pairing and grants, none of which was the problem. Everything else
  on the machine kept working, because macOS quietly asks its other resolvers and the mesh did not:
  it looked names up through the system's *global* configuration alone, so it could resolve neither
  its relay nor the discovery service, and had no address to dial any peer at. The mesh now keeps
  the system's nameservers and falls back to public ones when they do not answer, so a broken
  primary costs a slow first lookup instead of every node you have. A network that must keep its
  queries to itself names its own servers with `dns = [...]` in `mesh.toml` (`docs/fleet.md` §9),
  which replaces the fallbacks rather than adding to them; `https://<address>` there is DNS-over-
  HTTPS, for a network that blocks port 53 outright.

- **An Install link from the ADI Store no longer dead-ends on a machine that named the marketplace
  itself.** A marketplace's name is local — it is the word you chose when you added it — but the
  Store's pages can only print the word *it* publishes under, `store/…`. So a machine that had
  added the same manifest as, say, `adi` met "nothing called store/crm-suite" on every Install
  link, with the item sitting one screen behind under another word. That page now says which
  marketplaces this machine does follow that publish that item, and shows each one's row to open.
  It offers rather than redirects: two manifests can publish the same name for two different
  repositories, and which one gets cloned is not a choice to make on somebody's behalf.

## 1.16.0 — 2026-09-14

### Added

- **There is an ADI Store, and it is part of withadi.dev.** Everything a marketplace publishes can
  now be read by somebody who has never installed adi — a shelf of everything in it at
  **withadi.dev/store**, and a page per item with its screenshots, what it contains, what
  installing actually does to a machine, the publisher's long form, and the repository and commit
  it clones from. It is pages of the landing itself: same masthead, same paper, linked from the nav
  beside Docs, Source and Download. An item is `withadi.dev/store/crm-suite`, whose last two
  segments are exactly what you paste after `marketplace install` — so a link somebody sends you is
  the command you run. Every page carries a canonical URL, a line in the site's sitemap and a
  Markdown mirror for an agent to read, which is what makes any of it findable at all.

- **Installing from the Store is one click.** An item's page has an **Install** button; pressing it
  hands the item to your own control panel, which opens the dialog asking which project it goes
  into, already filled in. No command to copy, and nothing to add first — **the official
  marketplace is now on every machine by default**, under the name `store`, so `store/crm-suite`
  is an address that means something the moment you install ADI. It is an ordinary entry with no
  privileges: `adi-mono marketplace remove store` removes it, and it stays removed.

- The panel takes `?install=1` on an item's URL and opens that dialog on arrival, which is what
  makes the Store's button one click rather than one click and a hunt.

## 1.15.0 — 2026-09-14

### Added

- **The marketplace installs more than apps now.** An item is a *bundle*: a named collection of
  platform elements from one repository — agents, tools, dashboards, LLM and embedding backends,
  hive services, triggers, and a project of its own — and you can take all of it or exactly one
  element (`adi-mono marketplace install adi/crm-suite/tools/csv-import`). Each element is written
  through its own store's ordinary path, so what lands is a normal agent, a normal tool, a normal
  backend. Nothing arrives running: a trigger lands disabled whatever the publisher wrote, a hive
  service lands parked outside the supervisor's reach until you start it, a dashboard lands inert
  as it always has. An item may never carry Rust source or a compiled binary, and an install that
  finds either refuses before anything is written. Updating is per element and fast-forward only —
  an element you have edited is left alone and reported rather than walked over.

- **An install now goes somewhere you choose, and the same bundle can be installed more than
  once.** Pressing Install asks where: a new project (the default, and what we recommend), a
  project you already have, or globally — which is offered, marked, and never the default, because
  every agent on the machine can reach what lands there and a second copy of the same bundle would
  have nowhere to go. Each install keeps its own pin, so the CRM suite in one project can sit two
  releases behind the copy in another and update when you say so. Where a name is already taken, a
  project-scoped copy lands under one of its own (`csv-import-2`) and the install rewrites that
  bundle's own references — an agent's tools, its backends — to the ids that really landed, so the
  second copy's agent uses the second copy's tool. `--project` and `--new-project` do the same from
  the CLI.

- **A marketplace source may be a `file://` manifest**, so a bundle and the manifest that lists it
  can be developed and installed end to end before either has anywhere to be published. Fetching
  over the network is still HTTPS, always.

### Changed

- **The Marketplace screen is a shelf you browse and a page per item you act from.** A listing row
  is a link and carries nothing to press: the mark, the name, what the item contains in plain words
  ("agent · 2 tools · dashboard"), where it comes from compressed to `host/path @ 9f2c1d4`, and a
  dot saying what this machine already has of it. The item's own page is where everything happens —
  one filled Install, the publisher's gallery with a caption and a counter, the three things
  installing actually does to your machine, **What's included** with an action per element,
  **Installed here** with one block per copy, and the repository, commit, branch and address last,
  where somebody checking them knows to look. The version before this put an install button, an
  install form and an element list on every row, which read as a configuration dump rather than a
  place to find something.

## 1.14.0 — 2026-09-13

### Added

- **An operator can now see and change which embedding backend the code index, knowledge base and
  fact base each use, instead of only ever reading whatever an environment variable happened to
  say at startup.** New `adi-mono embeddings` command group (`backends`, `show`, `save`, `delete`,
  `settings`, `seed`), a matching `/api/embeddings/backends`/`/api/embeddings/settings` API, and a
  panel page at *Settings → Embedding backends* — modelled on the LLM backend registry, and
  deliberately smaller: no holds, no prober, nothing to migrate. Each backend states its runtime
  (`candle`, `ollama`, an OpenAI-compatible endpoint, or the deterministic `hash` stub), the model
  and width it produces, and any same-model fallback; a `candle` backend a build lacks the feature
  for is shown unavailable rather than silently broken. An API key is always named by the
  environment variable it is read from — this surface never displays or accepts a raw key.

### Changed

- **The licence now says plainly what a small organisation may do, and how far one licence
  reaches.** Restrictions 1(c) and 1(d) — embedding the Licensed Work in something you sell, and
  running it as a service — contradicted the small-organisation carve-out in the Grant of Rights;
  small organisations are now exempt from both. What has not changed is the reach: a licence covers
  one company, so anyone using the Licensed Work *through* another org's product or service needs
  their own. Nothing in the software behaves differently — read
  [LICENSE](LICENSE) if you run adi commercially.

### Fixed

- **Knowledge search could rank a note as current when its vectors were made by a different
  embedding model than the one doing the searching.** Two of the models in this tree happen to
  produce vectors of the same width, which is exactly the case a length check cannot catch — a
  search now checks the model by name, not just the width, so a stale vector is treated as
  absent, as the crate's own documentation always said it would be.

- **Swapping the embedding model the code index uses left every untouched file's old vectors
  mixed permanently into search results.** Re-indexing only re-embeds a file whose *content*
  changed, so a model swap with nothing else edited silently combined two different vector
  spaces in the same search. A model change is now detected and forces the same full re-index a
  format upgrade already does, so search never mixes vectors from two different models again.

- **The knowledge base, fact base, and code indexer now share one place to configure which
  embedding model each uses**, instead of each reading its own hardcoded default or environment
  variable. Existing installs keep exactly the model they already had — this only changes where
  the choice comes from, not what it resolves to, until an operator edits it.

- **The live graph hung work on a conversation that had not started it.** One card could wear
  dozens of children it never had — on a real machine, forty-five of them — and the fan of edges
  leaving it was most of what the page drew.

  An edge left the launching agent's conversation nearest in time, and where none of them had begun
  yet it reached *forwards* and took whichever began soonest afterwards: a cause that started after
  its effect. That is the ordinary case rather than a corner, because the graph keeps only an
  agent's newest six conversations, and an agent that spawns work all day has drawn conversations
  newer than nearly everything it launched.

  The rule only looks back now, and it asks the whole listing rather than the handful of cards
  already on the canvas: the conversation that was open when the work began is drawn even if it is
  far too old to have been picked, which is usually the one you were looking for. The page had the
  answer and was not showing it — on this machine the work hung off a bare agent pill while
  `Work BUGBOUNTY-809`, the conversation that really started it, sat undrawn in the same listing.

  Where the agent genuinely had nothing open — because the conversation is no longer in the store at
  all — the card still hangs off a pill bearing the agent's name, which is all the record supports:
  that agent set the work off, and which of its conversations did is written down nowhere.

- **An agent stood on the canvas as though it had started itself.** That pill was drawn as a root,
  level with *You*, which is the one thing on the picture that cannot be true: an agent cannot have
  launched anything unless something launched it first.

  It now answers to whatever that agent's own conversations answer to — usually you — so the chain
  reads *You → adi-agent → the work* instead of beginning in mid-air. Conversations with no launcher
  recorded still answer to *Unrecorded* rather than to you: most of a machine's history predates the
  record, and putting it under a person's name would be a different lie.

- **A conversation stopped and waiting on you could vanish from the chat rail with no way back —
  stuck for good.** A run a subagent launched for itself dropped out under the default "Only started
  by me" filter, and one belonging to an agent you had not starred dropped out under ★, even while it
  sat there asking a question only a person could answer. Hiding a chat could strand one the same
  way.

  All three now step aside for a run that is waiting on you: it stays in the rail's "Waiting on you"
  band regardless of the filter, the ★, or whether it was hidden, and shows there once rather than
  also in the Hidden list — the question is what needs seeing, not who started the conversation or
  where it was filed.

- **Opening the live graph on a busy machine drew the shape of the work with none of its words.**
  Fitting eighty-three cards takes the scale below the point where labels are dropped, so the first
  view was a field of unlabelled boxes — and no wrap setting or card limit tunes that out. An
  automatic fit now stops at the readable floor with the left edge on screen, where the roots are
  and where the story starts. The *Fit* button itself is unchanged: ask for the whole graph and you
  still get it, labels or no labels.

## 1.13.3 — 2026-09-12

### Added

- **A live graph of what set what off.** New page in the panel, and a door to it in the chat home's
  right rail under Marketplace: one canvas holding you, the conversations you opened, the ones
  those set off, and on down the chain. Left to right is causation, not time — a card further right
  was set off by the one before it.

  One card per conversation, with the agent it belongs to written under its title, so an agent is
  never a step of its own. Scroll to zoom, drag to pan, click a card to open the conversation.
  Pointing at one puts the rest in the bar: whose it is, where that agent is filed, who asked for
  it, and where it got to. A running conversation wears the orange dot, one waiting on an answer an
  amber one, one that ended badly a red one.

  A machine with a thousand conversations is still a graph you can read: at most six of each
  agent's are drawn and at most eighty in all, newest first, and the bar says how many there are
  altogether. Whoever started one of those is drawn as well, however long ago their own conversation
  was, so nothing on the canvas hangs from nothing.

  It costs no new endpoint: the picture is the two listings the panel already carries, read as a
  graph instead of as a table. One thing the store cannot tell it, and it does not pretend
  otherwise — a run records which *agent* asked for it, never which of that agent's conversations
  did. So an edge says that *that agent* set this off, and it leaves whichever of its conversations
  this one started nearest to.

## 1.13.2 — 2026-09-12

### Added

- **The tab strip answers the two gestures a browser has already taught.** In the macOS app's panel
  window, a wheel-click on a tab closes it, and a right-click opens the menu of what there is no room
  for on a chip: **Rename…**, **Pin Tab**, and, behind a divider, **Close Tab**. The app's own tab
  has no menu — it cannot be closed, the brand is not renamed, and it is already where pinning would
  put a tab.

  **Pinning** moves a tab up behind the app's and keeps it there, so its ⌘-number stops moving as
  dashboards open and close beside it. A pinned tab wears a pin where its ⨯ was and declines the two
  gestures that close a tab under the pointer; ⌘W and its own menu still close it, because both say
  what they are about to do.

  **Renaming** happens in the chip, which becomes a box holding the name it is wearing: ↩ keeps it,
  ⎋ leaves the tab alone, clicking away keeps what was typed, and an emptied box puts the page's own
  title back. ⇧⌘T now brings a closed tab back with its name and its pin as well as its address.

### Fixed

- **The ⨯ on a tab could not be clicked.** It was hittable only *on* its two thin diagonals — about
  0.9pt of stroke — and every other pixel of the glyph fell through to the tab underneath. On a tab
  that was not chosen, that selected it, which looks like a ⨯ doing the wrong thing; on the tab
  already in front it did nothing at all, which is how it was reported: "I can't close the current
  tab". The close button now has a target of its own, 22pt across the whole glyph and its slop, and
  the glyph sits on exactly the pixels it did before — the strip is unchanged to look at, and the
  target still stops short of where a long title truncates. ⌘W and a chip's own **Close Tab** were
  never affected.

## 1.13.1 — 2026-09-11

### Fixed

- **Settings → Shared assets said "Loading…" and never stopped.** The setting the last release added
  was unreachable from the panel it shipped in: the live channel keeps a list of the reads it is
  willing to watch, `/api/settings/shared-assets` was never added to it, and so the page's one
  request was refused every time. Opening the URL directly happened to work — the panel asks for
  everything once at startup — but clicking through to the page from anywhere else left it on
  "Loading…" for as long as the tab stayed open. The apps marketplace was quietly missing from that
  same list, which is why an install made in another tab didn't appear in one already open.

  A page that can't load its read now says what went wrong instead of loading for ever, and the list
  is checked against the panel's own source at test time, so the next page to be left off it fails a
  build rather than reaching somebody's screen.

## 1.13.0 — 2026-09-11

### Added

- **The control panel can fetch itself from a CDN near your browser, instead of over the link to the
  machine running ADI.** The panel is a large wasm bundle — plus its JS glue, two stylesheets and
  fonts — and every instance has always served that off its own disk. Where the browser is somewhere
  else, that is the worst possible place to serve it from: a paired fleet node over `n.adi`, a phone,
  a laptop reaching a machine on a bad connection, all of it crossing the slow link on every cold
  load. **Settings → Shared assets** now offers three answers: *This machine, always* — the default,
  and exactly what every release before this did; *The CDN, only when the browser isn't on this
  machine*, which leaves loopback and this instance's own `.adi` name alone and helps only the case
  that needs helping; and *The CDN, always*.

  The URL carries the version and **nothing** about the instance — no hostname, no node id, no
  per-install token — so every instance on the same version asks for the identical URL, and a browser
  that loaded the bundle for one of them has it cached for the rest. Only the very first load,
  anywhere, costs anything.

  **Choosing a CDN mode cannot leave you looking at a page that will not load.** Each import and each
  stylesheet carries a fallback to the same local path it would have used anyway, and it fires on any
  failure at all: offline, bucket down, or a version nobody ever published. At worst it costs one
  failed request per asset. `index.html` itself never moves — the instance you are talking to always
  serves that — and the stylesheets keep their integrity hashes, so a byte out of place is refused.

  This is also the first release that **publishes** to `cdn.withadi.dev`: the build that ships a
  version now uploads that version's assets before it builds a single binary. Until now the setting
  existed with nothing on the other end of it, which is the quiet way it could have been on and doing
  nothing. If you have never touched this setting, nothing about this release changes for you — and
  if it matters to you that a panel load never leaves the machine, that is what the default already
  is, and nothing else in ADI depends on a CDN mode.

- **There is a documentation site: [docs.withadi.dev](https://docs.withadi.dev).** It opens on what
  ADI actually is, in plain language, with a section for someone evaluating it on security and
  control and another for someone who wants the architecture. The first area written in depth is
  **Hive** — the operator's guide to services and the front door, and how they work underneath —
  joined by **Shared assets** for the setting above. It deploys itself on every change, so it tracks
  the code rather than the last time somebody remembered to publish it.

### Changed

- **A long chat opens at once, and stops re-downloading itself every second.** The control panel used
  to fetch every turn of a conversation — every tool call and every tool result — and then fetch all
  of it again a second later, for as long as the chat was open. On the longest conversation on this
  machine that was **3.4 MB a second**, of which nine tenths was tool input and output sitting behind
  folds nobody had opened. It now asks for the newest twenty turns with the runs of tool calls
  collapsed to the same receipt line the transcript already drew — **43 KB**, and the calls behind a
  run are fetched when you open it. Nothing looks different: the receipt says what it always said,
  and opening it shows the calls it always showed.

  The rest follows from that. **Earlier messages** at the foot of the transcript brings the previous
  twenty — at the foot because the feed reads newest-first, so history arrives below you and nothing
  on screen moves. The numbers in the right-hand rail still count the *whole* conversation rather
  than the page you are looking at, and the failures it lists are still links: clicking one widens
  the transcript, opens the run holding it and scrolls to the call, however far back it was. Sending
  a message no longer downloads the conversation back.

  Two fixes came out of the measuring. A `Write` call's preview — the one line a closed run shows —
  was the entire file it had written, up to 12 KB to fill a line a couple of hundred pixels wide; it
  is cut now. And every read of a chat was loading the whole transcript to look at its *last* turn
  (deciding whether an answer needed committing), ~180ms per read on a long one; it reads one row.

### Fixed

- **A Codex agent answered with its entire log, including the account it was signed in as.** An agent
  on a `process:codex` backend had no reader of its own, so what the chat showed as its answer was
  the whole file the run had written: a hundred-odd lines of startup logging, a banner, a replay of
  the prompt it had just been handed, and a token trailer. Two of those startup lines carry the
  signed-in account's id and **email address** — so a chat anyone could open was publishing them.
  Codex now gets read the way Claude already was, off its own event stream, and its answer is the
  answer. Belt and braces on the other half: the child is started quietly unless the agent asked for
  logging itself, at `error` rather than silence, so a Codex that fails to start can still say why.

  Two things the stream had been swallowing come back with it. A turn that **fails** now passes the
  provider's own error through, keeping the code and status alongside it — which is what lets a rate
  limit still be recognised as one, so an agent with more than one backend fails over to the next
  instead of stopping. And a turn that **completes** now says so: an unreported ending was being read
  as the kind worth classifying, which meant a clean run could be mistaken for a limit and take a
  perfectly good backend out of the chain.

## 1.12.0 — 2026-09-10

### Added

- **The marketplace has a page of its own, and an app can carry a mark and what it is about.**
  Browsing what somebody else published is not a settings act, so the marketplace has left the
  control panel's shell for a page at `/marketplace` — reached from a **Marketplace** band above the
  Apps rail on the chat screen, with the apps as the page rather than one panel among an explorer
  full of them. A manifest entry may now carry an `icon` and `keywords`: the icon is drawn beside
  the entry, and the keywords are tags under its description — and `adi-mono marketplace apps`
  prints them, so the terminal is not the door that knows less. An icon is an `https://` URL, or a
  `data:image/…` URI to carry the image in the manifest itself and have the listing fetch nothing at
  all; `http://` and bare paths are refused. An entry with no icon draws a package tile instead, and
  so does one whose icon will not load — a listing has no business looking damaged because somebody
  else's host is down.

- **An app has a page of its own now, with a gallery on it.** Clicking an app's name in the
  marketplace opens `/marketplace/<marketplace>/<slug>`: its pictures and clips, one at a time with
  thumbnails under them, then the long form its publisher wrote, then the repository and commit an
  install would actually clone. A manifest entry carries them as `readme` — Markdown, rendered
  through the same view layer the rest of the app uses, so markup in it never becomes markup on the
  page — and `gallery`, a list of `https://` (or inline `data:`) pictures and clips, each with an
  optional caption and, for a clip, a poster. Nothing plays by itself: a clip waits to be asked, and
  the page loads its bytes only then. An app that publishes neither still has a page; it is the
  listing row, at reading size, with what installs spelled out under it.

## 1.11.0 — 2026-09-10

### Added

- **The panel window has a browser's keyboard.** The app's window around the control panel answered
  no shortcuts at all: ⌘R did nothing, and ⌘W — the one keystroke a window full of tabs cannot do
  without — was unbound. It now carries the habits every browser has already taught, on the keys
  they are taught on: ⌘R to reload and ⇧⌘R to reload ignoring the cache, which is the one that
  matters after somebody rebuilds a dashboard; ⌘W to close the tab in front and ⇧⌘T to put back the
  last sixteen closed, each at the page it was left on rather than its front page; ⌘[ and ⌘] for
  back and forward; ⌃⇥ and ⌃⇧⇥ along the strip, wrapping; ⌘+, ⌘− and ⌘0 for the size of a page; and
  ⌘F to find in it, with ⌘G and ⇧⌘G stepping through the matches. ⌘1…⌘9 still pick a tab. They are
  real menu items and not bare keystrokes, so the menu bar says what each one does and System
  Settings can rebind any of them — and *File* names what ⌘W is about to do, **Close Tab** on a
  dashboard and **Close Window** on the app's own tab, which is never closed. The find bar says
  *found* or *No matches* and deliberately no count: WebKit publishes no match count, and a number
  counted separately in JavaScript would disagree with the highlighting WebKit itself draws.

### Changed

- **Services are lazy now: one does not run until its page is visited.** A service used to cost the
  same whether anybody was looking at it or not — the hive started everything at boot and kept it
  alive for ever. From this release the hive starts **nothing** that has a `proxy.host` until a
  request arrives for that host, and stops it again once an hour has passed with no request
  (`idle_stop: 30m` in its hive.yaml to say otherwise). While it comes up, the visitor gets a page
  that says the service is starting for them and turns into the service itself as soon as it
  answers — no reload, no 502 that looks like a fault. The stop is a `SIGTERM` first: the process
  gets 30 seconds (`stop_grace`) to finish what it is doing, and a request landing inside that
  window cancels the stop and keeps the service.

  **This changes what your existing hive.yaml means, and it is worth ten minutes before you
  restart.** Anything that has to be up whether or not a browser is pointed at it — a background
  worker, a webhook receiver, a queue consumer, an endpoint something else polls, anything a cron or
  another machine calls — must now say so:

  ```yaml
  services:
    webhooks:
      proxy: { host: hooks.adi }
      start: always          # ← without this it is not running when the call arrives
      runner: { script: { run: bun run hooks } }
  ```

  A service with **no `proxy.host`** is left alone: nothing routable means no request could ever
  wake it, so it keeps being started with the hive exactly as before, without needing a key. That is
  most databases, workers and sidecars, which is why the change is narrower than it sounds — it is
  the services with a `.adi` name, the ones you reach in a browser, that are now lazy.

  What you lose by not editing anything is a first visit that waits a few seconds behind a holding
  page. What you lose by not editing a webhook receiver is the webhook.

  **This works when routing and supervising are two separate processes, which on most machines they
  are.** A front door on `:80` routes what a per-user hive actually runs: the visit lands on the one
  that has no process to start, and the process belongs to the one that saw no visit. The two now
  pass it between them through a pair of small files in the store — the front door leaves the
  request, the supervisor picks it up a fraction of a second later and starts the service, and the
  traffic the front door goes on seeing is what keeps that service from being idle-stopped while
  somebody is still using it. There is nothing to configure, and a machine where one hive both
  routes and supervises never writes the files at all. **Both hives have to be running this
  version.** They share one binary, so an update covers both and each restarts itself once its
  binary is replaced — but until one of them has, a service a visit should have woken stays asleep
  and its host answers the `502` it always did.

  *Settings → Services* shows each service's policy and, instead of a running light, what it is
  actually doing: running, starting, idle-stopped, or stopped. An idle-stopped service is not
  reported as down, because it is not. Start and Stop still work by hand, and starting a service
  that way gives it the same full idle window a visit would. The service form in a project now
  offers **On demand** first, with **Always** beside it, and writes a `start:` key only when the
  choice is not what silence already means.

## 1.10.1 — 2026-09-09

### Added

- **A message can say it wants to be heard now.** Typed while `harness:adi` is still answering, a
  reply used to wait for that answer to finish before it was ever asked — the only way to say
  something new was to interrupt the whole turn with Stop. A new asap button beside Send, shown
  only while the agent is working, sends it to overtake the queue instead: it reaches the model at
  the very next tool-calling round, alongside whatever the turn was already doing, rather than
  after the answer lands. An asap message queued behind a `claude-sdk` or `process:*` run is heard
  when that run ends, the same as before — those engines have no door partway through a turn to
  reach it any sooner. A queued message that asked to overtake says so in the chat.

### Changed

- **The LLM backend form now asks what the runtime it is on actually takes.** Picking a runtime
  used to change nothing: a Codex CLI backend still asked for a provider, a base URL and an API key
  variable — four boxes that runtime never reads — while the knobs it *does* understand had to be
  typed as raw JSON from memory. Choose a runtime now and the rest of the form is that runtime's
  own questions: the login it can be pointed at (a vendor CLI says plainly that it signs in by
  itself, and that every backend on it therefore shares one hold), its suggested models as one-tap
  chips, and its dials as the controls the server declares for them — including the ones that
  depend on the provider, which appear when you pick one. Anything the runtime does not declare is
  still editable as JSON, and a login left over from another runtime is named on screen before the
  save drops it.

### Fixed

- **The LLM backends page loads.** It showed "Loading…" and never anything else: the page watches
  the backend registry over the live channel, and the server's list of reads that channel may watch
  did not include it, so the answer was never sent. Reloading the page directly onto its URL painted
  it once and then let it go stale, which is why it looked intermittent. The agent editor's model
  list came from the same read and was empty for the same reason.
- **A page that cannot load its data says so instead of loading for ever.** Every table read "not
  asked yet" and "asked, and it failed" as the same thing — an empty signal — and showed "Loading…"
  for both. A failed read now names its reason in the table it belongs to, and clears itself when
  the read starts working again. The live channel also answers a read it will not watch, rather than
  going silent on it.

## 1.10.0 — 2026-09-09

### Added

- **An agent can be given more than one way to answer a turn.** Until now an agent was welded to a
  single model: when that model hit its usage limit the run died, and you had to notice, pick a
  different agent and lose the thread. An **LLM backend** is now a thing in its own right — a
  credential, a model, its dials, how that provider says "you are out", and how much history it can
  be handed — kept under one name at *Settings → LLM backends*. An agent keeps its identity (its
  prompt, its tools, its directory, its memory) and holds an ordered **list** of backends instead of
  a model.

  A new conversation starts on the first row. When a backend answers with a quota or a rate limit it
  is held — centrally, keyed on the credential and model, so sixteen runs discover one limit once —
  and the same message is replayed on the next row, with the same prompt, tools and history, under
  one line of notice in the chat. A broken login, an error nobody recognises, or a list with nothing
  left is a stop that asks you, not a silent fallback. Nothing is ever summarised or trimmed to fit:
  a history the next backend cannot hold fails out loud. A held backend is found to be back by a
  prober in the background, never by making your next turn wait.

  `adi-mono llm backends|show|save|delete|settings|holds|release|probe` from the terminal, and
  `adi-mono llm migrate` lifts the model configuration each agent already had into a backend and
  puts it at the head of that agent's list, one for one, dry by default.

- **One endpoint every model client can be pointed at.** The LLM gateway takes the traffic from
  anything that speaks to a model — your own scripts, an agent's engine — and gives it one address,
  one place credentials live, and one record of what went out and what came back. The panel reads
  that record as a page: request by request, with the model, the tokens and the money beside it.

  It can also compress the same literal repeated dozens of times in a prompt into a short name and
  put the literal back before the client sees it. That last part ships **off and marked
  experimental**: measured on this machine it loses more to a broken prompt cache than it saves, and
  a gateway with it switched on says so at startup and warns on every request it rewrites.

- **Every agent definition now says which shape it is written in**, on its first line, and the app
  brings the store forward on the way up. `version = 3` in an agent's file is not decoration: at
  startup adi walks each definition from the shape it claims to the one this build reads — nothing →
  1 → 2 → 3, one step at a time — before the panel, the launcher or a trigger has read anything. A
  step runs once, an edit in the panel is not an upgrade, and a definition written by a *newer* adi
  than the one you are running is reported and left strictly alone rather than guessed at.
  `adi-mono agents migrate` is the same walk asked for by hand, and shows you the plan first.

### Changed

- **An agent that starts on an LLM backend no longer says what it runs on.** The backend already
  names the runtime, and the copy left on the agent was a second answer to the same question — free
  to drift from the one every launch actually used. It is gone from those files: the runtime field
  in the agent form is filled in from the backend at the head of the list and says so, and
  `adi-mono agents save --backend …` on such an agent is refused with the way to change it rather
  than quietly ignored. An agent with no backend list — one that drives a CLI, like `pty:claude` —
  still declares its own, because there is nothing to take one from.

  The migration does not guess: an agent whose stored runtime disagrees with its first backend, or
  whose first backend no longer exists, is held back with the reason and left as it was.

- **An older adi opening a newer store now says so.** It could never write to one — a definition
  stamped above what a build knows has always been left alone — but it came up silent about it and
  then served definitions in a shape it does not understand. It now warns once at startup, with how
  many and how new, and the agents a migration held back are named in that same log.

## 1.9.0 — 2026-09-08

### Added

- **The control panel opens inside ADI now, in a window of its own with tabs.** *Open control
  panel* used to hand `app.adi` to whichever browser the Mac opens `.adi` links with. It now comes
  up in the app: one icon in the Dock, one window that is where you left it, and no tab lost in a
  window of thirty. The panel is the **first tab, always** — it cannot be closed, and nothing can
  navigate it somewhere else, because a link that would opens a tab instead. So there is always
  something to come back to.

  Dashboards and hive services open beside it as tabs, named by the page rather than by their host.
  Clicking a dashboard you already have open brings that tab forward instead of opening a second
  copy of it. ⌘1–⌘9 select a tab, ⌘-click opens one, the ⨯ closes it and drops you back to the tab
  on its left. A link that leaves this machine — an issue tracker, someone's docs — still opens in
  your own browser, where your logins and extensions are.

  There is no address bar and no back, forward or reload button: everything this window can reach is
  a click away on the page it opens on, and the web view keeps all three of those on its right-click
  menu for the times it doesn't. The window's tab strip carries the mark and the wordmark as that
  first tab, so the page stops drawing its own while the app is around it — and ⌘K still opens the
  menu, from the keyboard, exactly as before.

  macOS only. Nothing about the panel itself changed: it is the same page on the same address, and
  opening `app.adi` in a browser works as it always did.

## 1.8.0 — 2026-09-07

### Added

- **Who is around, in the width of a few characters.** The strip of paired machines has moved out
  of the sessions rail and into the head of the right column, beside the Apps list, and it is a
  pile of faces now: one circle per name, active ones first, everyone past the fifth folded into
  a `+N` that names them on hover. An active machine wears one of six solid colours picked from
  its own name; an idle one is a flat grey circle — on a dark rail "brighter" read as switched
  *off*, so brightness no longer carries the meaning. The line beside the pile says it in words
  as well: "2 active now", the machine's name when there is exactly one, or "nobody active now".
  The pile follows the sources ticked in the rail's head, so unticking a machine takes its circle
  away with its rows, and a machine with nothing ticked shows everybody — an unset filter matches
  everything, the way an empty search box does. It used to show nothing at all, which left the
  whole strip invisible until you happened to open a menu you had no reason to open.
- **A message says who sent it.** On a machine more than one person can reach — a paired phone, a
  second laptop, a browser tab somebody left open on theirs — every message in a conversation now
  carries the machine and account it came from, and the reply box says which machine your words
  are about to leave for. On a machine paired with nobody nothing changes: there is one voice,
  and naming it on every message would be noise.

### Changed

- **The platform's own messages stopped pretending to be yours.** An await firing, a question you
  were asked settling, a quiet conversation being nudged about its open goals — each of those
  arrives as a message in the transcript, and each used to wear your bubble under a label reading
  "You", which named the wrong speaker every time. They have a shape of their own now: a rule
  down the left, a line saying what happened — "Woken by `adi.ci.finished` · check passed",
  "Answered by default", "Goal check · 2 open" — the id you would use to look the thing up set
  off at the right, and the message itself under it. The agent reading the conversation is told
  the same facts in the same place, so what you see and what it acts on cannot drift apart.

### Fixed

- **A chat opened from a paired machine is named by what was asked, not by who asked it.** Since
  1.6.0 the sender's name was written into the message text itself, so it led every title the
  rail, the run history tables and Analytics showed for that conversation, and the local model
  that names new chats read it too. The name now travels beside the message rather than inside
  it, and those listings show the words that were typed.

## 1.7.0 — 2026-09-06

### Added

- **Chats can be renamed.** Right-click a conversation in the rail for a Rename… item alongside
  Star and Hide — the same prompt-style rename the Fleet page's nodes already use. A blank answer
  clears the name back to the title the opening message would give it, and the new name is what
  every other listing (the rail, the run history tables, Analytics) shows for that conversation
  from then on.
- **New chats can name themselves.** Once a conversation's opening message is sent, a local model
  (an [ollama](https://ollama.com) `llama3.2:1b` on this machine — nothing leaves it) guesses a
  short title and renames the chat in the background, without holding up the reply. A manual
  rename always wins if it lands first. Turn it off from the Agents page, next to the run limit —
  the toggle is "Auto-name new chats", on by default.

## 1.6.0 — 2026-09-05

### Added

- **The chat home shows which paired machines are online.** A strip above the sessions rail
  lists every paired node, active ones first, each as a name beside the same status dot the
  Fleet page uses — reading the one presence record both draw from, so the two screens can never
  disagree about who's up. Under it: any request a node sends across the mesh now updates a
  shared last-seen record for that node, and a node reads as active for the minute after. The
  strip is absent on a machine paired with nobody.
- **A paired node's agent can be given instructions of its own, and a message it sends now says
  so.** Fleet settings gains an editor: write instructions for one specific paired node, and the
  next conversation *that node* opens here splices them in behind the agent's own system prompt —
  frozen the moment the conversation starts, so editing them afterwards never reaches back into a
  run already underway. Every message arriving from a paired node's own request is now tagged
  with that node's name in the transcript, so a conversation another machine started reads as
  such rather than looking like you had it yourself.

## 1.5.1 — 2026-09-05

### Added

- **The sessions rail can show several sources at once.** Fleet's node menu used to be a pointer
  — pick a paired machine and its sessions replace whatever was showing; pick another and it
  replaces that. It's a checklist now: tick any subset of paired, unlocked nodes, plus this
  machine, and their sessions merge into one rail instead of taking turns. Every row carries its
  own source on the meta line the moment more than one is selected, so which machine a session is
  actually on stays visible at the point you'd act on it — open it, reply, stop it, star it,
  delete it. The selection is remembered across reloads in this browser now, which it never was
  before: safe to do only because that per-row source label exists, so you're never acting on a
  machine you've forgotten you're pointed at.

## 1.5.0 — 2026-09-04

### Added

- **The paperclip takes any file, not just pictures.** Attach a PDF, a CSV, an export somebody sent
  you — it uploads the moment you pick it, exactly as a screenshot does, and the agent is told
  **where it is on this machine** so it can open the file with its own tools. That is the point of
  it: a run happens where the app runs, and until now there was no way to get a document from the
  browser you are typing in onto the machine that would read it. An image still goes to the model as
  a picture; anything else reaches it as a path, and now an image carries its path too — a
  screenshot you want *cropped* is a file, not only pixels. Drop it, paste it, or press the
  paperclip; up to 25 MB a file (5 MB an image, which is a provider's limit, not ours), six per
  message. The tray shows a file by name where a picture shows a thumbnail, and a sent one is a link
  in the transcript rather than a broken image.

### Changed

- **A marketplace app is a git repository now, and you name your copy of it.** Installing one used
  to fetch a packed bundle and land it under whatever the publisher called it — so the app arrived
  as a dashboard you did not name, could not tell apart from a second copy, and had no way to
  update short of reinstalling over it. It is now a `git clone`, checked out at the **exact commit
  the manifest pins**, into a dashboard you name at install time (`Sales CRM` → `sales-crm`,
  `sales-crm.adi`, renameable afterwards like any other). Installing the same app twice is
  ordinary rather than a collision. What lands stays a clone: `.git` intact, the pin on a branch
  tracking `origin`, the working tree clean — so you can read the app, edit it, commit your own
  work on top, and `git pull` it. **Update** moves a copy onto the commit its marketplace pins
  now, as a fast-forward, and refuses rather than walk over changes you made; forcing it is a
  separate ask that says what it costs. Two properties come with the pin: what you read on the
  listing is what installs, whatever the publisher pushes afterwards, and `git log` in the
  directory is the provenance of every byte in it. A repository that ships a hive file of its own
  has it dropped on arrival rather than getting a say in what this machine runs. Installing from
  the panel now starts the app too — pressing Install *is* the deliberate act; untick "Start it
  right away" for the old behaviour, which is still what the CLI does unless you pass `--start`.
- **An app you installed but have not started is on the Dashboards page, not hidden in the
  archive.** It used to arrive marked archived — which is how it stays out of the supervisor's
  reach — and that put it behind the Archived disclosure, where nobody looks for something they
  just installed; the install read as an install that had not happened. Such a row now sits in the
  main list saying **not started**, with its services reading the same instead of "not allocated",
  and both its name and a Start button on the row run it. Nothing changes for a dashboard somebody
  archived on purpose: the two are told apart by whether the app has ever been started, which is
  recorded the first time it is. Publishers: an entry now carries `repo` and a full 40-character
  `commit` instead of `artifact`, and a manifest still written the old way says so on sync
  (`docs/marketplace.md`).
- **The chat rail opens on the sessions you started.** The filter box in the Sessions head has
  been there since 1.1.0, but it opened on **All sessions** — and on a machine whose agents launch
  each other, that is a rail where the four conversations you had are somewhere among the four
  hundred the machine spawned for itself. **Only started by me** is now the default, so the rail
  answers "what was I just doing" first and the rest is one press of the funnel away. Nothing is
  hidden quietly: the funnel is lit from the first draw because the list is narrowed, whatever is
  on screen stays listed whoever started it, a live terminal session stays listed because nobody
  records who opened one, and **All sessions** still shows everything. Two things to know if the
  rail looks short: a conversation from before 1.1.0 is attributed to nobody and so is not counted
  as yours, and a machine with no chats at all still reads "No chats yet — press New to start
  one." rather than blaming the filter.

## 1.4.2 — 2026-09-03

### Fixed

- **The Windows package is built again.** 1.4.1 shipped without one, so no Windows machine could
  take that release at all: a diagnostic section written for the macOS front door read a file's
  permission bits through `std::os::unix`, which Windows does not have — and although that code
  can never run there, it still had to compile there. This is 1.4.1, for Windows.

## 1.4.1 — 2026-09-03

### Fixed

- **The front door can be installed on a Mac again.** Since 1.0.0 it could not, on any machine,
  and nothing said so. A root daemon is worth no more than the file it runs, so ADI refuses to
  point one at a binary an ordinary user could replace — correctly, because with the daemon's
  self-watch that is a way to become root without a prompt. But the binary it was naming lived
  inside the app bundle, and an app dragged into `/Applications` belongs to whoever dragged it:
  the refusal fired on every install, `.adi` route and repair, every time, and it fired *before*
  the password prompt, printing its reason where only a subprocess could see it. Machines whose
  front door predated the check kept working and hid it; anyone else got a `.adi` that resolved
  and then hung, with three green ticks in the setup panel above it. The daemon now runs a
  root-owned copy of `adi-hive` that the privileged install puts in `/Library/Application
  Support/ADI/`, which is exactly what the rule was asking for. One consequence worth knowing:
  a copy in root's keeping cannot be refreshed by an auto-update, so after one the front door
  goes on proxying with the build it was installed with — the services list says so and offers
  **Update the front door to this build**, and everything else about the update lands as usual.
- **The repair now reaches the machines it was written for.** 1.4.0 taught ADI to notice a front
  door that was installed and answering nothing, but it only offered to fix a daemon definition
  it recognised — and it recognised them by a filename that daemons installed before 1.0 do not
  carry. The one machine the check existed for was therefore the one it skipped. A definition is
  ours if it runs a program we install, whatever generation wrote it; one repointed at somebody
  else's build is still never rewritten, only started. A dead front door is also now repaired
  ahead of a merely stale one, since the repair fixes both on its way past.
- **A diagnostic report describes the root daemon.** It detailed every per-user service and said
  nothing about the only one that answers `.adi`, so an archive from a broken machine looked
  exactly like an archive from a working one. It now carries that daemon's definition verbatim,
  whether the program it names is present, whether that program is the build the app shipped,
  and whether the automatic repair has ever run here.

## 1.4.0 — 2026-09-03

### Fixed

- **A front door that stopped is put back when you open ADI again.** `.adi` names are answered by
  a root daemon, and the only question ever asked about it was whether its file was on disk. So a
  machine where the file had been copied but launchd had never loaded it — a password prompt
  cancelled halfway through the first install, a background item switched off later — reported
  itself perfectly set up while every `.adi` name resolved and then went nowhere. It does not even
  look like a failure: the daemon is also what puts its address onto `lo0`, and macOS drops packets
  to an address no interface owns, so the browser never gets an error page. It just loads forever,
  in every browser, and reopening the app fixed nothing because the file was still exactly where it
  was supposed to be. Opening ADI now asks the address rather than the file, and offers to put the
  daemon back — at most once every few minutes, so a prompt you dismiss does not follow you around,
  and never for a front door you repointed at your own build. The services list grows a **Repair the
  front door** button for as long as it is silent, `adi-mono dns grant-network` is the same repair
  from a terminal, and a diagnostic report now prints `front door answering  NO` and says which
  command fixes it, instead of showing three green gates above a machine that does not work.

## 1.3.0 — 2026-09-03

### Changed

- **The whole product is drawn to one design system now**, written down in `design/DESIGN.md`
  and valued in one file, `design/tokens.css`. The control panel is dark — there is no theme
  toggle any more — and quieter: sidebars and bars recede, the transcript sits on the lightest
  surface at 15.5px, tables lost the cards around them, labels lost their capitals, and one
  orange per screen marks the one action or live state that matters. Type is Geist, with Geist
  Mono only for what a machine wrote or will read — paths, ids, commands, model names. Every
  icon is Lucide, at one stroke. The mark is flat: three hexagons in the ink around them, no
  gloss, no motion. The same rules reach the front door's error pages, the pages the mesh
  gateway serves, the shell every dashboard is generated into, the mesh client, the disk image
  and the landing at withadi.dev. Nothing about what the app does changed; a dashboard you
  already have picks up the new shell the next time it is listed.

### Added

- **You can now join another machine's fleet from the control panel.** Settings → Fleet has a
  *Join a fleet* panel: paste the invite the other machine minted, press Join, and this machine
  dials out and pairs. It then shows the password that pairing minted — once, because neither
  machine stores it — and the link to the other machine's panel at `app.<name>.n.adi`. Before this
  the page could only mint invites, so the machine doing the *dialling* needed somebody at a
  terminal to run `adi-mono mesh join`; that is precisely the machine most likely to have nobody
  who wants one.

### Fixed

- `adi-mono mesh join` printed the wrong address to open after pairing — the name the *other*
  machine files you under, which resolves nowhere on yours. It now prints the name you file it
  under, which is the one that works.

## 1.2.1 — 2026-09-02

### Fixed

- **ADI starts on a Windows machine that has never had a compiler on it.** The installer put
  everything in place and then Windows refused to run any of it: *"the code execution cannot
  proceed because libstdc++-6.dll was not found"*, over an offer to reinstall that could not
  help. The released binaries were linked against a GCC runtime library that is not part of
  Windows and that nothing installs; they now carry it inside them. Install this version over the
  broken one — an ADI that cannot start cannot update itself.

## 1.2.0 — 2026-09-02

### Added

- **Windows installs like an app now.** Download `ADI-Setup-x64.exe`, click through it, and what
  you get is one entry in the Start menu called ADI. Opening it starts the platform, opens the
  control panel, and leaves an icon by the clock you can start, stop and reach ADI from. Before
  this, the download was a zip of four `.exe` files and four `.cmd` files in one folder, and the
  first thing it asked a new person was which of them to run — a question with no good answer,
  since all four are the platform and none of them is the app. The four are still there, because
  the platform is genuinely four supervised services; they are in a `bin\` folder now, exactly as
  they have always been hidden inside `ADI.app` on a Mac. The install goes into your own user
  account and needs no administrator, `adi` lands on your PATH, ADI appears in Installed apps, and
  uninstalling gives back the `.adi` domain and leaves `%USERPROFILE%\.adi` — your projects,
  secrets and database — untouched. The one administrator prompt, for the `.adi` domain, is now
  asked during the install where a prompt is expected, instead of arriving unexplained the first
  time you opened something.

- **The Mac app updates itself, from the app.** The window now shows which version you are on and
  a button that fetches the next one. This was only ever on the control panel before, and the
  control panel is `app.adi` — a page reached through a name ADI itself has to resolve. So the one
  fault that most needs a new version, a `.adi` route that has stopped working, was also the fault
  that hid the way to get one: nothing loaded, and the only remaining advice was to download the
  disk image again by hand. The button runs the copy of the CLI inside the app bundle and talks to
  GitHub over your Mac's own DNS, so it works when nothing of ADI's does. It says what it is doing
  — including that ADI closes and reopens itself to finish — and a version that turns out not to
  work is still rolled back, exactly as a background update is.
- **"Something not working?" makes one file to send.** A second button at the foot of the window
  collects everything that could explain a fault — the versions, the two permissions, every
  service and what its supervisor last did with it, the `.adi` route, what is listening, whether
  the panel and the front door actually answer, the tail of every log, any crash reports — into a
  single archive, and shows it in Finder ready to attach to a message. It reads only; nothing is
  started or stopped, so it is safe to press while something is broken. It also tells you in the
  window what it already thinks is wrong, which for a stopped service or a missing route is the
  whole answer and needs sending to nobody. Secrets, your database and agent transcripts are never
  opened, and any credential-looking value in the config it does copy is blanked out first. The
  same thing is `adi-mono diagnose` in a terminal, for a Mac where the app will not open at all.
- **…and a second button next to it opens the issue for you.** *Open an Issue* goes straight to
  GitHub with the report already written up: which build this is, which macOS, whether each of the
  three setup steps is done, what every service is doing, and anything the report flagged — with a
  blank space at the top for what actually happened. Those are the details that decide whether a
  bug can be looked at, and every one of them used to cost a message asking for it. Drag the
  archive into the box and it is a complete report.

## 1.1.0 — 2026-09-01

### Added

- **A Mac installs `bun` for itself.** A dashboard is a pair of bun servers, and macOS only ever
  *assumed* bun was there: a Mac that had never installed it by hand still scaffolded a dashboard,
  still listed it, still gave it a hostname — and then served a dead host, with nothing on screen
  saying why. Starting the stack now fetches the pinned build into `~/.bun/bin`, checked against
  its published SHA-256 before it is ever made executable, exactly as the Linux node installer has
  done since 1.0.0. A bun you already have is reported and left exactly as it is — we do not
  upgrade one out from under your other projects — and a Mac with no route to GitHub still comes
  up, because only dashboards need it. `adi-mono bun` asks for the step on its own and says in one
  line what happened.
- **A phone pairs by being shown a code.** Scanning is the primary pairing action on iPhone and
  iPad now: an invite is over nine hundred characters, so a QR code is how it gets onto a phone,
  and the text field is the fallback for a camera that is refused, absent, or pointed at nothing.
  A machine paired this way is filed under its own name instead of a key-derived
  `viewer-25f6795fa6`.

### Fixed

- **Opening a dashboard your phone holds no grant for no longer answers "The node refused this
  service."** Tapping one asks the machine to share it and then opened the page immediately — but
  a node's gateway serves from a snapshot it re-reads every few seconds, so the request was judged
  against a registry that had never heard of the grant. The phone waits that window out now. It
  read as a flake rather than a bug, because iPhone usually won the race and iPad usually lost it.

## 1.0.1 — 2026-08-27

### Added

- **The chat rail can be narrowed to the conversations you started.** A fleet starts most of its
  own work — an agent launches a helper, a trigger fires one on an event, a script runs one on a
  schedule — so a rail of four hundred conversations mixed the handful a person actually had in
  with everything the machine had spawned for itself, and nothing recorded the difference. Every
  run now writes down who asked for it at the one moment that is known, the launch: a person,
  another agent by name, or automation with nobody watching. The Sessions head gains a filter box
  offering **All sessions**, **Only starred** and **Only started by me** — the first two being the
  starred-only toggle that was there before, now one option among three. Two cases worth knowing:
  a conversation opened before this release is attributed to nobody and deliberately does *not*
  count as yours, because a filter that read every unattributed session as a person's would show
  a year of agent-spawned runs under your name; and whatever is on screen stays visible whichever
  filter is on, since a filter must never hide the conversation you are reading.

- **One run can be launched on a different model, or with its permissions loosened, without
  editing the agent.** An agent definition is a template and editing it is usually the right way
  to change what a run does — the exception is the launch that is deliberately unlike the others:
  try this task on the big model, run this one under `bypassPermissions` because it is a scratch
  checkout. Doing that by editing the agent means remembering to edit it back, and forgetting is
  how an agent ends up permanently on settings somebody chose for one afternoon. The composer
  gains a run-settings panel, and `adi-mono agents run` takes `--set model=opus`,
  `--set permission_mode=bypassPermissions`, `--set unattended=true`, repeatable. `--set <key>=`
  with nothing after the `=` *unsets* what the agent pins for this run, back to the engine's own
  default, which is the only way to say "the agent fixes this and this run should not". The
  override travels with the launch and is re-applied on every later turn of that conversation, so
  a chat cannot answer its second message as a different agent than its first. Settings only: a
  run cannot grant itself a tool, a secret or a knowledge base its agent was not given, because
  those are the agent's identity rather than its dials. The panel remembers what you set per
  agent in this browser, beside the working directory it already kept.

## 1.0.0 — 2026-08-27

The first release under a stable version number. Two things are in it: a browser tab can now be
paired with a machine and render its control panel with nothing listening in between, and five
security fixes — one of which closed a path from any web page the operator happened to visit to
code running as root on their machine.

**One thing to do after updating.** This release replaces the local certificate authority (see
below), so `https://app.adi` will warn until you trust the new one. On macOS:
`sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain
~/.adi/mono/hive/tls/ca.pem`. The old root is inert from here and worth removing from your trust
store. Plain `http://` is unaffected, and the front door logs the instruction on every start
until it is done.

### Security

- **A web page you visit can no longer drive this machine's control panel.** The panel has no
  login: it listens on loopback and treats everything that reaches it as the operator. But `.adi`
  resolves machine-wide, so `http://app.adi/api/*` was an address any page open in the operator's
  browser could post to — and because the panel reads JSON out of a body whatever its type claims,
  a `text/plain` POST was a CORS *simple* request: no preflight, nothing to consent to, the side
  effect just happens. The end of that chain was root, `POST /api/fs/write` being jailed to a
  directory that holds the `hive.yaml` the root front door re-reads every three seconds and runs.
  Every `/api/*` request is now refused unless its `Origin` is absent or names the host it was
  sent to. This is not authentication and does not pretend to be — it stops a web page driving the
  panel; a process already on this machine can still send whatever it likes.

- **The root front door launches nothing at all.** The rule that strips service runners from a
  hive running as root was applied only to *imported* hives, leaving the top-level file's own
  `run:` exactly where it was — and the file that got the exemption is the one that needed the
  rule, since the root daemon is pointed at a store file that is user-owned by design. A `run:`
  written there was executing as root within three seconds, no restart needed. The decision moved
  to the accessor the supervisor actually calls, which as root now returns nothing and names the
  services it dropped.

- **A root daemon will not run a program an ordinary user can rewrite.** Installing the front door
  resolved its program as a sibling of whichever binary was doing the installing, so `adi enable`
  from a repo build was enough to put a `target/release` path into a root plist — after which a
  plain `cargo build --release` became root within about a minute, with no prompt. Installation
  now refuses if that program, or any directory above it, is owned by a non-root user or is
  group- or other-writable, and names the component at fault before anything is written.

- **The local certificate authority may only vouch for this machine's own names.** The CA you are
  asked to install as a system trust root was bounded only in path length — nothing constrained
  *names*, so it could sign a certificate for `google.com`, for a bank, or for your own SSO, and
  every browser on the machine would have accepted it. It is now constrained to the `adi` DNS
  subtree, `localhost` and `127.0.0.0/8`, which is exactly what the front door serves. Because the
  copy in your trust store is not the copy on disk, an existing CA is replaced outright rather
  than quietly rebuilt — hence the re-trust above.

- **The store is written owner-only.** Every file it held landed at whatever the umask said, which
  is `0644` on a stock macOS account. That included this node's long-term mesh identity key, and
  the invite nonce and ticket that are together a *complete* invitation to join. macOS puts every
  local account in `staff`, so a second account on the machine could read all of it, and every
  backup and sync carried the same bytes. New files are opened `0600` and directories `0700`;
  existing ones are repaired as they are read, keeping the owner's own bits so a tool script stays
  executable.

### Added

- **A browser tab is its own peer, and it pairs by dialling.** `mono-mesh-client.withadi.dev` is a
  page that holds its own key, dials the machines it has been paired with, and renders each one's
  control panel — no server, no open port, nothing listening behind it. Everything on the screen
  came over QUIC from a machine that is not reachable from the internet. Long-lived streams work
  both ways, so the panel's live channel, its event streams and its websockets all run through it.
  Pair by running `adi-mono mesh invite` **on the machine you want to reach** and giving the token
  to the page.

- **Pairing a phone is pointing it at a code.** An invite is around a thousand characters, and
  getting that onto a phone was the whole friction. `adi-mono mesh invite` now draws it as a QR at
  a terminal; the Fleet page has a **Show pairing QR** button that mints one and counts down its
  ten minutes; and the browser client has a **Scan** button that reads one. The code carries the
  token rather than a URL, so a phone's own camera app will only offer to copy it — the page says
  so, because that failure is silent and looks like a broken code. Redirected output is unchanged,
  so scripts that read this command keep working.

- **A phone sees what each machine runs, not just its panel.** Under every paired machine are the
  dashboards that machine is running, read from the node itself. A row your pairing did not grant
  says **Allow**, and the first tap asks the node for it.

- **⌘K answers on the page it just took you to.** The palette was mounted only inside one shell,
  so using it, jumping somewhere, and pressing it again did nothing — it stopped working exactly
  where you had started trusting it. Both shells now take their rows from one list, so they cannot
  come to disagree about what the app can do, and **Pair new device** is one of those rows: it
  lands on Fleet and raises the QR.

- **The chat's right rail says who you are talking to, and where.** Chat Analytics counted what a
  conversation cost and what went wrong in it, and never named the agent having it — the name was
  on the session row you clicked to get here and nowhere on the screen you landed on. Above it
  there is now an **Agent** block of its own: the agent's name and what it is doing right now
  (waiting on you, answering, running, awaiting a wake, idle), the backend and model behind it and
  the project it is filed under; the conversation's **working directory**, when it started and
  when it last said something; and the settings that explain the behaviour in front of you — its
  permission mode, how many tools, knowledge bases and secrets it carries, whether it keeps a
  memory, and whether it runs unattended. It appears before the first turn lands, which is when
  the counts below it have nothing to show yet.

- **Analytics opens with what is running right now.** The page led with a fortnight of history,
  so it could tell you what this machine had done and nothing about what it was doing. A panel
  above the totals now names every run in flight — the agent, the project it is filed under, the
  task it was given, how long it has been at it and when it last said something — and the live
  sessions of interactive agents beside them, since those keep no run history to appear in.
  The times climb while you watch, and when nothing is running the panel says so rather than
  vanishing, which reads the same as a page that hasn't loaded.

- **An agent is edited on its own page**, at `/agents/new` and `/agents/<name>/edit`, rather than
  in a form that opened under the list. The page paints filled, survives a refresh, a deep link
  and Back, and a rename leaves the URL pointing at what is in the form. Settings in a chat's
  Agent panel opens that agent's editor rather than the list you were already past.

### Changed

- **The `tcp:` and `ctl:` grant families are withdrawn from the fleet page and the CLI.** Both were
  offered as examples and neither was ever enforced: what actually gates the raw-forward path is a
  different list entirely, and nothing anywhere consumed `ctl:`. This failed *closed*, so it was
  never exploitable — but an operator who added `tcp:127.0.0.1:22` believed they had opened
  something and had not, and one who removed it believed they had closed something and had not.
  Both beliefs are worth correcting. They still parse and load, so existing `fleet.toml` files are
  unaffected; `ctl:` is explicitly reserved.

### Fixed

- **A Linux node stops taking its whole session down with one runner.** `kill` on procps-ng keeps
  only the *first digit* of a bare negative pid, so stopping one hive runner was a `SIGTERM`
  broadcast to every process the caller owned — control panel, dashboards, DNS and the session
  manager itself. Linux pids reach seven figures and a node's all begin with `1`, so this fired
  every time. It read for weeks as "the node keeps losing its linger and dying"; losing the linger
  was the aftermath, not the cause. macOS parses the same argument correctly, which is why it only
  ever surfaced on Linux.

- **A fronted app keeps its own `Authorization` header.** The stored mesh password rode
  `Authorization`, attached whenever the client had sent none — so a page sending its own bearer
  token to its own API suppressed the password, drew a challenge from the node, and popped the
  browser's native password prompt on an ordinary `fetch`. The document itself carried no such
  header, so the page always loaded and only its AJAX calls prompted, which looked like a site
  asking for a password at random. The password now rides `X-Adi-Authorization` and is stripped at
  the gate, so it never reaches the service and the app's own header arrives untouched. A node
  from before the split still works.

- **A release will not ship a panel with no layout.** The dev server writes the same directory the
  release build embeds, so its partial output could land between the two and ship an `index.html`
  from one build beside the assets of another. Nothing failed — the missing stylesheet hit the
  single-page fallback and was served as HTML with a `200` — and the panel came up with its markup
  intact and no styling at all. Every asset the page asks for is now checked to be present, after
  the UI build and again after the binary has embedded it.

### Performance

- **The store no longer flushes every write to disk.** Making the store owner-only had replaced a
  plain write with one that also fsynced, which was a durability change smuggled in under a
  permissions one and paid on every task, manifest and run record the app saved.

## 0.3.3 — 2026-08-26

### Fixed

- **Linux and Windows have builds again** — 0.3.2 shipped for macOS alone. `domain`,
  `frontdoor_addr` and `frontdoor_label` became accessors in an earlier commit and only the
  macOS paths were updated with them; the Linux and Windows ones sit behind `#[cfg]`, which a
  Mac never compiles, so the tree looked green everywhere except the release builder. 0.3.2's
  fleet fix reaches a node with this release.

## 0.3.2 — 2026-08-26

### Fixed

- **A node's deeper hostnames are reachable over the fleet.** `<service>.<node>.n.adi` used to
  mean exactly four labels, so only a service whose name was one label had an address from
  another machine: `nosh.zomro-de1.n.adi` worked and `app.nosh.zomro-de1.n.adi` — the very same
  machine's `app.nosh.adi` — was answered with *not a fleet hostname*. The node label is now
  simply the one before `n.adi`, and everything to its left is the service, which is exactly
  that machine's own hostname with its `.adi` taken off. Grants name the whole thing
  (`http:app.nosh`), and the control panel's links, transfers and dashboard rows follow.
  Both machines need this version: a node running an older one refuses the name on the wire.
  Plain `http://` works as soon as it is granted; `https://` to a name that deep needs a
  dotted `proxy.mesh_nodes` entry (`nosh.<node>`) on the viewer's front door, because one
  wildcard label covers one level.

## 0.3.1 — 2026-08-21

### Fixed

- **Linux and Windows have builds again.** 0.3.0 published no Windows package at all, and a
  Linux one cut by hand off a laptop — the release builder had been unable to produce either
  since the code index arrived, because that brought the first C++ into a tree whose build
  hosts only ever had a C compiler. Nothing about the software itself is different here: this
  is 0.3.0, built where it was supposed to be built.

## 0.3.0 — 2026-08-21

### Added

- **The version, and the way to the next one, live in the top bar.** Every screen says what
  this machine is on. When a newer release is published *for this platform*, an Update button
  appears beside it, shows what is in it, and installs it — download, checksum, signature,
  swap, restart, and an automatic roll-back if the stack does not come back. macOS, Linux and
  Windows alike.
- **This changelog**, and the release pipeline that carries it all the way to that button.
- **An agent can stop and ask you something.** A run that needs a decision leaves a question
  in the conversation and waits on your answer instead of guessing; the chat says it is
  waiting, and the sessions rail marks it in blue so you can find it among forty others.
- **A run can be told something while it is still working** — the next message queues instead
  of bouncing, and a turn that runs out of rounds wraps up rather than throwing the work away.
- **A run can ask to be woken**: by an event, by the clock, or by a script that decides.
- **Messages carry images**, and every engine that can be shown one is.
- **You can speak a message into the composer**, in whichever transcription engine you pick.
- **Knowledge outlives the run that worked it out.** An agent can write what it learned into a
  knowledge base, search it by meaning later, and keep some of it private to itself.
- **A conversation can be reviewed by another conversation**, so what a run got wrong is fed
  back rather than read once and forgotten.
- **Chat analytics**: what every agent has actually run, which have never been launched at
  all, where a conversation went wrong, what was said twice, and what a given day cost.
- **A conversation can be starred**, and a starred one is never aged out by the session cap.
- **Conversations keep one shell**, so a directory is named once and every command after it
  lands in the same place.
- **The adi loop speaks to z.ai's GLM models**, and its own tools — Read, Write, Edit, Bash,
  Glob, Grep — are available whichever provider is running the loop.
- **A dashboard is edited beside the page it draws**, and you can point at the part you mean.
- **A dashboard moves to another machine in two clicks**, and the dashboards rail shows the
  whole fleet rather than only this machine.
- **The fleet reaches further**: a node can route through a relay of ours when a direct path
  will not form, a node's own panel opens from the rail with the password already held, and
  the Linux installer now brings its own pinned, verified copy of bun.
- **AdiFleet on iPhone and iPad** — a phone that views the fleet and never hosts it: full-screen
  dashboards, a Home Screen icon, and connections that retire themselves when the network
  changes.
- **A project's slug can be edited**, and every store filed under the old one follows it.
- **`adi-mono indexer`** — the code index, in-tree: search by symbol, by text, or by meaning,
  and find copy-paste however thoroughly it was renamed (`docs/indexer.md`). Its Rust-only
  counterpart `adi-clone-lint` proves the renaming from HIR rather than guessing it
  (`docs/clone-lint.md`).
- **Every crate keeps a generated page of the shapes it moves** (`structs.gen.md`).

### Changed

- **The control panel wears a real component library.** `adi-ui` owns the tokens, the tables,
  the trees, the markdown and the code editor, instead of each page carrying its own copy.
- **The sessions rail opens as a shortlist, not the register** — the first nine answer to a
  number, and the rest arrive a page at a time.
- **Onboarding asks for the fields the route you picked actually needs**, and no others.

### Removed

- **The wasm employee engine.** An agent is a process again; the backends that survived do
  everything it did and can be run from a terminal.

### Fixed

- **The updater's checksum step called a tool Linux does not ship**, so no Linux node could
  update itself. It hashes in-process now, on every platform.
- **A dev build reports the version it was built from**, so a control panel run out of a
  checkout no longer reads as a failed auto-update.
- **A run is named by when it started, not by its pid** — the kernel reuses those, and a
  recycled one made a finished run look alive.
- **A run whose engine never started says so** instead of sitting at "unknown", and a call
  nothing is left to answer stops reading as still running.
- **A chat moves in the rail when it speaks, not when it is read.**
- **The box you start a chat in is the box you answer in**, and the box you say it in is the
  box you stop it from.
- **A table in a message renders as a table**, not as a row of pipes.
- **A wrapped bullet is one bullet.** A markdown list hard-wrapped across lines — which is
  every list written to a line limit, and most of what an agent writes in a chat — had the
  tail of each item escape the bullet and land under the list as its own paragraph.
- **Dictation could be started and then never stopped.**
- **The macOS bundle stopped shipping an instruction older Macs do not have**, which had made
  it refuse to launch there.

### Performance

- **The store keeps itself out of Spotlight**, which had been indexing every session file.
- **A session listing is a row read, not a directory walk** — and it asks once per listing
  rather than once per session.
- **A message re-renders its own card**, not the whole transcript.
- **A migration that could never finish stopped running four hundred times per request.**

## 0.2.0 — 2026-08-01

### Added

- **Auto-update.** A pushed tag is the whole release: every platform is built, verified, and
  published, and every installed machine takes it on its own — checksummed, signature-checked
  on macOS, health-checked after the restart, and rolled back if the stack does not come back
  (`docs/adi-update.md`).
- **The app is the chat.** Once the root agent exists the front door is a conversation: every
  session on the left, the agent above the composer, dashboards on the right. A guided setup
  wizard stands in until then.
- **The adi loop** — our own agent loop, answering on any provider you name, with its own
  hands: Read, Write, Edit, Bash, Glob, Grep.
- **The fleet.** Another machine, reachable at a name you type, over a mesh that needs no open
  port: `*.n.adi`. A Linux node installs over ssh; an iPhone views it and never hosts it.
- **Windows.** The whole workspace cross-compiles and runs there — Task Scheduler in place of
  launchd, NRPT in place of the resolver files — with real-Windows CI.
- **Agent-authored dashboards**, filed under projects, with an embedded agent chat that starts
  in the dashboard's own directory.
- **Secrets**: encrypted and scoped, injected into runs through a per-agent allowlist, with an
  OAuth broker for the values that expire.
- **An event bus**, and triggers that fire on what it publishes.
- **A shared SQLite store** every agent, tool, and dashboard can reach.
- **Tools** as a first-class entity — user CLIs, system tools, and the per-agent bin directory
  that puts them on a run's `PATH`.
- **Project hooks and workspaces**: scripted working copies, each with its own terminal.
- **Docker services** in the front door, including attaching to a container that already runs.
- **The control panel became a workbench** — one explorer over every scope, a store browser, a
  file editor with highlighting, and tables you can sort, hide, reorder and have remembered.
- **Install the control panel as an app.**

### Fixed

- **Two services on one host** no longer share a socket that can only carry one request.
- **The front door hot-swaps proxy routes on reload**, so a new domain needs no restart.
- **A hand-repointed front-door daemon is never auto-migrated** out from under you.

## 0.1.0 — 2026-07-16

The first release: the platform that everything since is built on.

### Added

- **ADI DNS** — a local split-DNS resolver serving the `.test` and `.adi` zones and forwarding
  the rest, with a status file and a landing page.
- **The `.adi` front door** (`adi-hive`): one HTTP door for every service on the machine,
  supervising the runners behind it and allocating their ports through a registry.
- **The macOS app** — a menu-bar and windowed shell over `adi-mono`, notarized and stapled.
- **`adi-mono`**, the one CLI: projects, tasks, agents, triggers, services, ports, updates.
- **The control panel** at `app.adi`, and the project registry, task tree, and agent store
  behind it.
- **Agents you can run, watch, and stop**, filed under projects like everything else.
- **Triggers** — background code fired by webhooks and their kin.
- **Auto-update from one published DMG.**
