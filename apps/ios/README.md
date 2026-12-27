# adi Fleet — the mesh on a phone

A phone joins the fleet as a **viewer**: it holds an Ed25519 identity, is authorized by key like any
other peer, and reaches a node's services over the same `adi/mesh/http/1` that a Mac uses. What it
never does is host. It runs no hive, no DNS, no services, and answers exactly one ALPN — the
pairing one, so a node can dial back to be enrolled. Everything else it
initiates.

That asymmetry is the whole reason this needs no entitlement, no VPN profile, no paid developer
membership and no open port. It is also why the app is a viewer and not a node: a node is
`adi-mono` under a supervisor, and iOS has neither.

```
WKWebView → 127.0.0.1:<port>  (a listener inside this app)
          → [iroh, ALPN adi/mesh/http/1]
          → the node's mesh gateway
          → the node's local service
```

## Apps

The app opens on **Apps**: the control panel's home grid, natively — every dashboard on every
paired machine as a tile, with the icon its manifest names (else the panel's stock one for that
app, else its initials). A tap opens it exactly as a row on the Fleet tab does, asking the node
for the grant first when this phone does not hold it.

The list is the mesh catalog (`viewer::catalog`, see *Dashboards* below), which carries each
dashboard's `icon` for this screen. The glyphs are Lucide; one the app has no drawing for falls
back to initials, so a new icon name on a node never breaks a tile — add it to `ICONS` in
`apps/macos/lucide-gen.py` to draw it.

## Chats

**Chats**, the second tab: every conversation on every paired machine in one list, and each one
as a native transcript. It is the control panel's own chat page, spoken natively rather than
shown in a web view — the same `/api` the panel's web UI calls, reached the same way a
dashboard is:

```
URLSession → 127.0.0.1:<port>   (the `app` service's loopback listener, as above)
           → the node's control panel, behind the node's password (Keychain → Basic)
```

So there is no chat protocol in the mesh and nothing new on the node. `NodeAPI.swift` is the whole
client; `ChatModel.swift` holds the list and one open thread; `Markdown.swift` draws what an agent
writes.

Things worth knowing before changing it:

- **It polls; nothing streams.** The panel has no token stream. An answer in flight is a turn with
  `pending: true` whose text grows between reads, so an open chat is read once a second while the
  agent works and every five seconds otherwise, and the list every five seconds while it is on
  screen. The panel's own web client keeps the same paces.
- **The list is filtered by the node.** The four choices are the panel's own (`?filter=`), and
  the default is *Only started by me*: on a shared machine or fleet where agents and other people
  launch runs, only this person's own sessions fill the default inbox.
- **Chat folders (dirs)** are synced from `/api/user/me/config` (`chat_folders`) across paired
  machines and shown as filter tabs above the chat list (plus in the macOS sidebar), with a native
  folder editor to create, edit, or delete folders.
- **Awaits list**: active awaits appear both in-chat above the composer (with one-tap ignore,
  sub-agent jump links, MCP auth, and ADI report confirmation) and in the global Awaits list across
  all paired machines.
- **Inline HTML widgets**: fenced `adi-ui` / `adi-snippet` blocks and `ADI_SNIPPET:{...}` tool
  outputs render interactively in a sandboxed `WKWebView` with strict no-network CSP, dark ADI
  tokens, auto-sizing, and `window.adiSnippet` chat triggers.
- **Native ADI links**: `[[adi:kind:target|Label]]` pills, `![[adi:...]]` resource cards, and panel
  URLs (`/chats/...`, `/tasks/...`, `/knowledge?...`, `/files?path=...`, `http://<label>.adi/…`)
  open natively in Chats, Tasks, Knowledge, Files, or Apps.

## Tasks, Knowledge, and Files

- **Tasks** (`/api/tasks`, `/api/tasks/detail`, `/api/tasks/conversations`): multi-machine task list
  with status and project filters, running-agent indicators, subtasks, linked chats, comments, and
  task creation/completion/archive actions.
- **Knowledge** (`/api/knowledge`, `/api/knowledge/notes`, `/api/knowledge/search`): multi-machine
  knowledge base browser with scope filters, semantic and exact-text search, markdown note viewer,
  and note creation/editing.
- **Files & directories** (`/api/fs/list`, `/api/fs/read`): native store directory browser and
  file viewer reachable from Fleet, Chats, and `[[adi:file:...]]` links.
- **A message has no id.** A turn is `(agent, run, seq)`. A chat is a run of an agent on a node.
- **Tool calls arrive folded** (`fold: true`): one `calls` step per run of calls, drawn as a
  one-line receipt, and fetched (`/api/agents/run/steps`) only when opened.
- **The transcript is a plain `VStack`, not a lazy one.** With the scroll anchored to the bottom, a
  lazy stack's height estimates never settled when scrolling up through a long answer and the main
  thread spun. A read holds one page of turns (`NodeAPI.page`); *Earlier messages* asks for more.
- **Links to the machine's own apps open in the app.** `http://<label>.adi/…` in a message is a
  host only that machine resolves; tapped here it becomes that service over the mesh, asking the
  node for the grant first if this phone does not hold it. Everything else goes to the browser.

Not in the native chat: attachments (a message that carries some says how many), voice, editing a
sent message, and choosing a model per launch. **Open in the control panel**, in a chat's menu,
opens the same conversation in the web UI for those.

### Working on it without pairing

A debug build takes `ADI_DEV_PANEL=<name>=<url>` and lists that panel as a node, reached directly
instead of over the mesh. The simulator shares its Mac's loopback, so:

```bash
SIMCTL_CHILD_ADI_DEV_PANEL=mac=http://127.0.0.1:8000 xcrun simctl launch booted family.adi.fleet
```

shows the chats of the machine it was built on. It replaces the transport and nothing above it,
and it is compiled out of a release build. `AdiFleetUITests/ChatTests` drives the chat screens the
same way (its header has the command); it only reads, unless `ADI_CHAT_AGENT` names an agent to
send one message to.

## Build and run

```bash
./build.sh              # iOS simulator: builds the core, generates the project, installs, launches
./build.sh macos        # native macOS app: builds the macOS core, generates project, builds & launches
./build.sh macos-build  # native macOS app build only
./build.sh device       # iOS device build (open the project once to pick a signing team)
./build.sh core         # just the Rust staticlibs (iOS simulator, iOS device, macOS)
./build.sh project      # just regenerate AdiFleet.xcodeproj from project.yml
```

`project.yml` is the source of truth for the Xcode project; `AdiFleet.xcodeproj` is generated from
it with [xcodegen](https://github.com/yonaskolb/XcodeGen) and committed so that opening the app needs
only Xcode. A setting changed in Xcode's UI is lost at the next `build.sh project`.

Signing uses the team in `project.yml` — the paid **IHOR HERASYMOVYCH** team, `752556J5V6`.
Override it with `DEVELOPMENT_TEAM=XXXXXXXXXX ./build.sh device`.

The app declares no capability, so a free **Personal Team** signs it just as well — but the two
differ in one way worth planning around. A free team's provisioning profile lasts **seven days**,
after which the build stops launching and has to be reinstalled; a paid one is minted for a **year**
(check with `security cms -D -i .build-device/Products/AdiFleet.app/embedded.mobileprovision |
plutil -p -`, which is also how to tell which you actually got — `codesign -dv` reports the team
identifier, and the certificate's own name can name a different one).

### Neither build uses `-destination`, on purpose

This Xcode ships the iOS SDK without the iOS **platform** component, so it reports every real device
as ineligible ("iOS 26.5 is not installed") and enumerates no simulator destinations at all. Both
failures happen during destination resolution, before anything is compiled, and both are avoided by
naming the SDK instead: `-scheme … -sdk iphonesimulator` for the simulator, `-target … -sdk
iphoneos` for a device. The products are identical, and `simctl` / `devicectl` install them by
identifier without Xcode's device machinery. The alternative — a multi-gigabyte `xcodebuild
-downloadPlatform iOS` — buys nothing here.

## The design system, natively

The screens are drawn to [`design/DESIGN.md`](../../design/DESIGN.md), from the values in
`design/tokens.css` restated in `AdiFleet/Tokens.swift` (a native app cannot import a
stylesheet; change a value there first). `Tokens.swift`, `Controls.swift` and `Lucide.swift` are
the same files as `apps/macos/Sources`, so a fix lands in both by copying.

- **Dark**, one surface (`--bg`) cut by hairlines; the navigation bar and the segmented control
  take the tokens through the appearance proxies `ADI.applyAppearance()` sets at launch.
- **Type** is Geist, Geist Mono for keys, hosts and commands only. The variable TTFs live in
  `AdiFleet/Fonts` (OFL beside them); xcodegen adds them as resources and `Info.plist`'s
  `UIAppFonts` registers them. Missing, the roles fall back to the system face.
- **Icons** are Lucide, drawn as SwiftUI paths by the generated `Lucide.swift`
  (`python3 apps/macos/lucide-gen.py`). The one system-drawn control is the `PasteButton`,
  which keeps its own glyph because the tap on it *is* the pasteboard consent.
- **One orange per screen**: the send button in a chat, *Pair a node* on the empty fleet, *Pair* / *Copy command* on the
  two pairing paths, *Open* on the name-a-service form. Everything tinted takes ink.

## Pairing

The handshake is symmetric and which side dials is a deployment choice, so the
sheet offers both directions. They end in the same registry record, and a node paired either way is
indistinguishable afterwards.

**Invite a machine** — the phone mints, the machine spends. The default, and the right way round
when you are sitting at the machine:

1. Tap **Pair a node**. The phone mints a single-use invite once its relay session is up.
2. Copy or AirDrop the command it shows, and run it on the node:
   `adi-mono mesh join adi-invite:…`
3. The node dials back. The phone files it under a petname and the row appears.

**Enter an invite** — the machine mints, the phone spends. The right way round when whoever holds
the phone is not at the machine, or has no terminal to paste into at all:

1. Run `adi-mono mesh invite` on the machine (`--ttl <minutes>` if it will not be spent right away).
2. Tap **Pair a node → Enter an invite**, paste the token, tap **Pair**.
3. The phone dials out to the machine. Nothing opens a port, on either side.

It is a paste field and not a camera: the token arrives by whatever channel is already open, and a
camera permission bought to read a code off a screen you could paste from would be a permission
bought for nothing. The QR stays on the *minting* screen, where the token is on a terminal and the
phone is the thing holding a camera.

**The password is never typed**, whichever direction it went. The minting side mints it (§8): in
the first direction that is this app, and in the second it is the machine, which hands it over once
in the join reply. Either way it goes straight into the Keychain — `ThisDeviceOnly`, so it cannot
follow an iCloud account onto a device that was never paired. Only a rotated password brings up a
prompt.

> An invite is **one machine, once**, whatever its TTL. Two people spending the same token is not a
> thing that works, and the second one is told the nonce is spent — which matters when handing an
> invite to someone you cannot talk to, like App Review. Mint one each.

## Dashboards

A node's dashboards are listed under it by name, and a tap opens one full-screen on its own origin
— the same page, the same `/api`, as on the machine itself.

Two things had to be true for that, and neither is a protocol change:

**The list comes from the node's control panel.** `adi/mesh/http/1` deliberately cannot answer
"what do you serve?" — the node refuses an unauthorized peer *before* it looks at its route table,
so that nobody can enumerate a machine's services by watching two refusals differ. But `app` is a
service like any other: it is what the default grant names, it is behind the node's password, and it
already publishes `GET /api/dashboards`. A phone holding that password is entitled to the answer, so
it just asks (`viewer::catalog`).

**A dashboard nobody has named is not shared yet.** §8 makes the default grant `http:app` and
nothing else, on purpose — pairing a phone must not hand it every page on the machine. So a freshly
paired node lists its dashboards with *Not shared with this phone yet*, and the tap asks for the
grant (`POST /api/fleet/grants/add`) before binding the port. That asks through the panel the phone
is already inside, with the same password, so it is a reach and not an escalation: `http:app` can
already create dashboards and run tasks. What the grant buys is the browser reaching the page
directly, on its own origin, instead of driving it through the panel.

The grant is mirrored into the phone's own registry afterwards, so its node list agrees with what
the node will actually serve — the same thing pairing does for the grants it writes. The mirror is
never consulted when opening: the node decides every request on its own copy (§5).

A page's `confirm`, `alert` and `prompt` come up as the phone's own dialogs. What it opens in a new
tab comes up in a sheet over it when only this app can open it: a page of the same service, whose
port is this app's own, or an app that the address names, `http://<label>.adi/…` on the same machine
and `http://<label>.<machine>.n.adi/…` on another one that this phone is paired with. As with a tile,
the grant is asked for first if this phone does not hold it. Links in a chat follow the same rule
(`AppRoute`). Any other web or mail address goes to the phone, and nothing else is opened (`NewTab`).

A sign-in therefore leaves for Safari, and it can finish there only if it returns to a public
address, as *Callback relay* does for a secret. *OAuth sign-in* returns to the page's own address,
where nothing answers while Safari is in front, because the app is frozen. A tool server's sign-in
returns to a loopback port of its machine, and on the phone that is the phone itself.

## Two decisions worth knowing

**A port per service, not one gateway.** On a Mac the front door owns `*.n.adi` and hands the
gateway a `Host` to parse. Nothing on an unjailbroken iPhone can make `n.adi` resolve without a
Network Extension, so there is no hostname to route on. Instead each `(node, service)` gets its own
loopback listener, and the target belongs to the listener rather than being read off each request.
That preserves what §4 exists to protect — a service is one origin — so relative URLs, cookies,
`localStorage` and WebSocket upgrades all behave normally. The ports are recorded and re-used across
launches (`viewer::ports`), because an origin that moved would drop the page's stored state every
time. For the same reason a port outlives the pairing: a machine that is forgotten and paired again
under the same name comes back on the port it had.

The node therefore sees `Host: 127.0.0.1:<port>`. That is correct rather than a compromise: §3
forbids rewriting `Host` so that a node's absolute redirects land back on the origin the browser is
actually on — and here that origin *is* the loopback port. Routing on the far side never reads
`Host`; it uses the service label in the frame.

**Everything but a dashboard is named, not discovered.** The protocol still has no "list your
services" call, and dashboards are only listed because the control panel knows them by name (above).
For the rest, the app shows what the node's grants name: `http:app` lists one service; `http:*` lists
what it can and offers a field to name another. Nothing here guesses.

## Losing the connection, and finding it again

A phone changes network all day — out of the door onto cellular, back onto Wi-Fi, a tunnel, a long
while in a pocket — and none of it may need a person to pull anything down or relaunch the app.
Three things can go stale, each with its own repair, and all three live in the core
(`crates/adi-mesh-ffi/src/viewer.rs`):

| what | when it goes | the repair |
| --- | --- | --- |
| the pooled connections | every time the app is frozen | a new pool; the next request dials (`resume`) |
| the loopback listeners | the system takes a suspended app's sockets back, and a listener that lost its socket *"will no longer be listening … even after it has been resumed"* (Apple TN2277) | every listener binds its own port again (`resume`) |
| the endpoint itself — its UDP sockets, its relay session, its idea of the network | the network changed, changed and changed back, or changed while the process could not watch | a new endpoint on the same identity (`reconnect`) |

The third is the one a new pool cannot fix: it dials again over the *same* endpoint. iroh repairs
an endpoint in place when it sees the network change, but it compares interface lists to decide
whether anything happened — so the same Wi-Fi after a detour through cellular reads as nothing —
its "did I just wake up?" check is switched off on iOS, and it re-binds a socket only on the two
errors it knows, where a socket the system took back mostly answers `EBADF`.

Who asks for which:

- **Back in the foreground** → `adi_mesh_resume`, and `adi_mesh_reconnect` as well when the app was
  away for 20 seconds or more (`FleetModel.resume(after:)`). Under that the connections are
  probably alive, and a page with a socket open should not be cut off for a glance at a message;
  past it the machines have given up on them anyway.
- **The network path changed with the app open** → `adi_mesh_reconnect`
  (`NetworkChangeWatcher` → `FleetModel.networkChanged`), once the new path has held for 600 ms.
- **Nobody said anything, and requests keep failing** → the core looks into it by itself: two
  failures in a row, nothing succeeded for 20 seconds, no page still being carried. A machine that
  is off and a connection that is lost look the same from one request, so it first asks a
  *witness* — the machine that answered most recently and has not failed since. If that one still
  answers, the endpoint is fine and is kept; only if it does not, or there is nobody to ask, is
  the endpoint replaced. It backs off either way (15 s doubling to 5 minutes), because a fleet
  whose only machine is switched off looks exactly like a lost connection for as long as it is.

A reconnect closes the old endpoint *before* binding the new one — two endpoints alive on one key
race for the same relay session — and keeps every loopback port, so a page keeps its origin. A
request that arrives during the swap waits for the new endpoint; one that was in flight on the old
one starts over on the new one instead of failing (nothing had reached the service yet). So does an
invite that was being spent, and it cannot pair twice, because a machine honours each invite once.
Streams that were open are cut, which is why a reconnect is not done on every foregrounding.

And the screens ask again on their own afterwards, which is the half that was missing longest: the
apps grid is re-read on every foregrounding and network change and, for a machine that could not be
reached, every few seconds while the app is in front (`RootView`); the "node is not reachable" page
a web view may be showing reloads itself; a service that failed to open has **Try again** and
takes it by itself when the mesh reconnects. Chats were already polling.

## What is not built

- **Real `*.n.adi` names in Safari.** That needs an `NEPacketTunnelProvider` to own DNS and TCP
  system-wide, which needs the Network Extension entitlement and a paid membership. The Rust core
  is already the right shape for it — the same viewer, with a packet source instead of a listener.
- **Serving from the phone.** A viewer hosts nothing, deliberately.
- **Background operation.** iOS freezes the process, and the app makes good what that cost on the
  way back to the foreground (see *Losing the connection, and finding it again*). A push-driven
  wake would be a separate design.

## Testing against a real node

```bash
bash apps/linux/test-node/run.sh adi-phone-test     # a throwaway node, ~25 s
docker exec -u adi adi-phone-test sh -c \
    'export PATH=$HOME/.local/adi/bin:$PATH; adi-mono mesh join <the app's invite>'
```

The node ends up with two viewers — the Mac from `run.sh` and the phone — which is the intended
shape: a grant is per peer, so the Mac reaching it proves the node is healthy and any phone-side
failure is the phone's.

Never point this at the demo node: re-pairing rotates a password that may be on screen.
