# ADI.app (macOS)

A standard windowed app that controls **local ADI services**. The window is a small dark
panel drawn to [`design/DESIGN.md`](../../design/DESIGN.md): the mark and wordmark, what ADI
is doing as a dot and a word, the services switch, and one filled button into the control
panel. **DNS** is the first built-in service.

The app is a **thin trigger**: all control logic (config, launchd supervision, the
`.adi` route + admin prompt, status) lives in `adi-core` and is exposed as the bundled
**`adi-mono`** CLI. Every button runs `adi-mono <args>`, and the live view is the JSON
`adi-mono status --json` emits. (`adi-mono` is the current name; it will be renamed to
`adi`.)

> Runtime files live under `$HOME/<dir>/mono/`, where `<dir>` comes from the
> `ADI_DIR` env var (default `.adi`, the adi platform home) — so by default
> `~/.adi/mono/dns/`. The `mono` subdir keeps this app's files isolated from the
> platform's own (`hive`/`cocoon`/`workforce`). launchd labels are namespaced
> `family.adi.app.*`. This app never stops or restarts the production `adi` daemon
> or collides with its ports.
>
> A login-launched LaunchAgent only sees env vars set in the launchd session, so
> to override the directory use `launchctl setenv ADI_DIR <name>` (then relaunch),
> not a shell `export`.

## Build

```bash
apps/macos/build.sh                 # ADI.app        — the real install
apps/macos/build.sh --flavor dev    # ADI Dev.app    — installable beside it
```

Produces `apps/macos/build/<name>.app` and `apps/macos/build/<name>.dmg`. The script builds
the release Rust binaries, compiles the Swift sources with `swiftc` (no Xcode
project), assembles the `.app`, code-signs it, and packages the DMG via
`dmg/make-dmg.sh` (see **Disk image** below).
Requirements: Xcode command-line toolchain, `cargo`.

Signing is **ad-hoc** by default (fine for local use). Set `SIGN_ID` to a
"Developer ID Application" identity to sign for distribution (hardened runtime +
secure timestamp).

## Flavours: running a build beside the real install

`--flavor dev` builds **ADI Dev.app**, a complete second install that shares nothing with the
real one: it serves `.adi-dev`, keeps its store in `~/.adi-dev`, supervises under
`family.adi-dev.app.*`, resolves on 10063 and fronts on `127.0.0.54:80`. Both can be installed,
enabled and running at once — which is the point, since the alternative is testing a change by
overwriting the copy that is currently serving.

The identity is one type, `adi_config::Flavor` (`crates/adi-config/src/flavor.rs`). Ask any
build what it is:

```bash
adi-mono flavor                    # the release install
adi-mono --flavor dev flavor       # what a dev build would touch
adi-mono --flavor dev status       # ...and what it currently has running
```

`--flavor` is global, so every subcommand takes it. Two named flavours exist — `release` and
`dev`, guaranteed disjoint by a test — and **any other id also works with no code**, deriving a
whole identity from its own name: `--flavor staging` gives `.adi-staging`, `~/.adi-staging`,
`family.adi-staging.app.*` and ports of its own. Every field is separately overridable
(`ADI_DOMAIN`, `ADI_DIR`, `ADI_RESOLVER_PORT`, `ADI_FRONTDOOR_ADDR`, `ADI_SUPERVISOR_PORT`,
`ADI_APP_NAME`, `ADI_BUNDLE_ID`, `ADI_LABEL_PREFIX`, `ADI_AUTO_UPDATE`), and an explicit
variable always beats the preset.

Three things are worth knowing:

- **The bundle carries its own flavour**, in `Info.plist`'s `ADIFlavor`. Both apps ship the same
  `adi-mono`, so a CLI that read the flavour from the environment would give *both* the release
  install — and the dev app would enable, disable and reconfigure the real one. `Core.swift`
  reads the key and pins every CLI it launches.
- **The identity is exported, not re-derived.** `Flavor::env()` goes into every service
  definition and every spawned runner, so a service launchd starts at login resolves the
  identity its installer had rather than re-deriving today's presets.
- **Only `release` auto-updates.** A dev build that ran the updater would pull the released
  bundle over its own. `adi-core` does not register the updater outside the release flavour,
  and `adi-update`'s default target is the flavour's own bundle.

A dev install still needs its own privileged step — its own `/etc/resolver/adi-dev` and its own
root front-door daemon on `127.0.0.54` — so `dns install-route` prompts once, exactly as the
real one did. Nothing it does touches `/etc/resolver/adi`, `family.adi.app.*` or the running
resolver.

To undo one completely: disable it (`adi-mono --flavor dev disable`), remove its route
(`dns remove-route`), and `rm -rf ~/.adi-dev`.

## Disk image

`dmg/make-dmg.sh <ADI.app> <out.dmg> [flavor]` packages the install window: the app, the
`/Applications` symlink, the background picture, the committed Finder layout and the
volume icon. `build.sh` and `release.sh` both call it, so the design cannot drift between
a local build and a notarized one.

```
dmg/background.html            the art; rendered headless, this is what to edit
dmg/background-<id>.tiff       committed, 1x + 2x in one file so Retina is sharp
dmg/layout.applescript         the Finder view settings (window size, icon positions, bars off)
dmg/layout-<id>.DS_Store       committed, baked from the above by driving Finder once
dmg/check-contrast.py          the readability guardrail
dmg/make-assets.sh             regenerates both, per flavour
```

The layout is baked once and committed rather than applied at build time, because
applying it means driving Finder over AppleScript — slow, and needing an automation
permission the CI runner does not have.

Three things about the design are load-bearing and easy to break:

- **The cards exist for contrast, not decoration.** Finder writes each icon label onto the
  background — black under Light appearance, white under Dark — and a disk image cannot
  override either. Only luminance 0.175–0.183 clears 4.5:1 against both; the cards are
  `#79756F`, the one grey in the token family's range that does, pinned by that constraint
  rather than picked. `make-assets.sh` renders the exact glyphs Finder will draw and refuses
  to ship art whose worst pixel under the text misses. It is not a formality: a draft that
  measured 4.60:1 as a flat colour really shipped 3.42:1 once a texture went over it. The
  art itself is flat and on the design tokens — a monochrome mark, no masthead blur, no
  gradient — and the guardrail stays green.
- **Nothing load-bearing goes below y=340.** The Finder path bar follows a *global* user
  preference; when on it takes ~28pt off the icon view and clips the background with it.
  `layout.applescript` turns it off per-window, but a viewer can switch it back on.
- **Names and coordinates are paired across files.** `layout.DS_Store` stores positions
  against the item names `ADI.app` and `Applications`, and the background against the path
  `.background/background.tiff`. Rename any of them, or move an icon without moving its
  card in `background.html`, and the window opens wrong with no error anywhere.

Assets are **per flavour**, and the layout has to be as well as the art: Finder keys an icon
position on the item's *name*, so the release layout would leave `ADI Dev.app`'s icon unplaced.
`make-assets.sh` asks `adi-mono flavor` for the name and passes it into the art, so a disk image
cannot announce a name its bundle does not ship under.

To change the art: edit `dmg/background.html`, then regenerate every flavour —

```bash
for f in release dev; do apps/macos/dmg/make-assets.sh --flavor "$f"; done
```

adding `--bake-layout` if any geometry moved.

## Release (signed + notarized)

For a DMG that opens on any Mac with no Gatekeeper warning:

```bash
set -a; source ~/peronal-projects/VTT/.env; set +a   # TEAM_ID, AC_USER, AC_PASS
apps/macos/release.sh
```

`release.sh` finds the Developer ID cert for `TEAM_ID` in the keychain, runs
`build.sh` with hardened-runtime signing (nested `adi-dns` + the app), signs the
DMG, submits it to Apple's notary service (`notarytool --wait`), and staples the
ticket. Credentials are read from the environment and never stored in the repo. If
`AC_USER`/`AC_PASS` are unset, the DMG is signed but left un-notarized.

It also takes `build` or `notarize` to run one half. That is for CI, which wants the
compile and the wait in Apple's queue timed as two steps rather than one opaque
half-hour; locally, run it with no argument and it does both.

Verify a finished DMG:

```bash
spctl -a -t open --context context:primary-signature -v build/ADI.dmg  # -> accepted / Notarized Developer ID
```

## Use

Open the DMG, drag **ADI** to Applications, launch it. The window walks through moving the
app and the two permissions, then shows the **ADI services** switch — flip it to turn all
services On/Off (`adi-mono enable` / `disable`) — and **Open control panel**. Quit from the
app menu (⌘Q).

Turning **On** installs the `family.adi.app.dns` LaunchAgent (`launchctl bootstrap`,
runs now + at login, auto-restart via `KeepAlive`) and, on first enable, the `.adi`
route (`/etc/resolver/adi` + the landing daemon — one admin-password prompt). The status
line reads `Running` / `Starting…` / `Off` beside a green, orange or grey dot.

### The control panel, in the app

*Open control panel* opens a second window of ADI's own — `https://app.<domain>/` in a `WKWebView`
(`Sources/PanelWindow.swift`, `Sources/WebPanel.swift`) — rather than handing the URL to whatever
browser the Mac opens `.adi` links with. Same page, same origin, same WebSocket; what it buys is
that the panel is *in the app*: one icon in the Dock, one window that is where you left it, and
not a tab lost in a window of thirty.

**There are no tabs and no top bar.** The window stays dedicated to `app.<domain>/`; any navigation,
link click, `target="_blank"`, `window.open`, or ⌘-click to any other host — dashboards, hive
services, localhost ports, or external sites — opens in a new tab in the default browser
(`NSWorkspace.shared.open`). *File › Open in Browser* opens the current control panel page in the
default browser as well.

**The title bar wears the app's surface and stays AppKit's** (`WindowChrome`). Both halves matter:
the band is `--bg-side` rather than the system grey that leaves a seam across the top, *and*
double-click to zoom or minimise, dragging, and the window menu all work — because they are the
real title bar rather than an imitation of one. `.windowStyle(.hiddenTitleBar)` makes SwiftUI keep
the bar transparent, while `WindowChrome` removes `fullSizeContentView` (and keeps it out on
`NSWindow.didUpdateNotification`) so clicks in the title bar reach `NSThemeFrame` directly.

**The keyboard is on the menu bar** (`Sources/PanelCommands.swift`): ⌘R reload and ⇧⌘R reload
ignoring the cache; ⌘W close the window; ⌘[ and ⌘] back and forward; ⌘+, ⌘− and ⌘0 for zoom;
⌘F to find in page, ⌘G and ⇧⌘G for next and previous match. `FrontPanel` bridges the active panel
window to the menu bar.

**Unsaved edits are asked about** before a tab or window closes, before a reload and before ⌘Q
(`WebPanel.askToLeave`). A `WKWebView` drops a page without the question a browser asks, so the app
sends the page the same `beforeunload` event and, if the page cancels it, shows a sheet with *Leave*
and *Stay*. A page that does not answer within a second goes without a question: it hangs or has
crashed, and would otherwise keep its window from closing.

Five things about it are load-bearing and easy to undo by accident:

- **App Transport Security has to be told about the zone.** `Info.plist`'s
  `NSAppTransportSecurity` excepts `<domain>` (plus `NSAllowsLocalNetworking`), and `build.sh`
  restamps that exception per flavour beside `ADIDomain`.
- **The front door's own CA is trusted for local hosts** (`didReceive challenge`), so `https://app.adi`
  loads even before the CA is trusted system-wide.
- **The JavaScript panels and file picker are implemented** (`WKUIDelegate`). The webapp guards
  destructive actions with `confirm()`, and `<input type=file>` requires `runOpenPanelWith`.
- **The web view is owned by `WebPanel`, not built by the representable.** A representable that
  made its own would hand SwiftUI a fresh, blank page on every body rebuild, losing the history,
  the scroll position and anything half-typed.
- **A panel window's delegate is `CloseGuard`**, in front of SwiftUI's own, because SwiftUI has no
  hook for "should this window close" before macOS 15. Every call it does not answer itself has to
  reach SwiftUI's delegate, which runs the window from them.

Right-click → *Inspect Element* works (macOS 13.3+): this is a window onto your own machine, and
whoever opens it is likely the person changing what it shows.

### The two controls at the foot of the window

Below a rule, on **every** step including the two setup ones, sit the two things that have to
work when nothing else does (`Sources/Maintenance.swift`).

**Update.** The installed version, what the release channel says about it, and one button —
*Check for updates*, becoming *Update to X* when there is one — the window's one orange
button while it is, at which point *Open control panel* steps back to an ink fill. It runs the bundled CLI
(`adi-mono update check` / `update run`) and reaches GitHub over the system's own DNS.

> **It is in the app, and not only on the control panel, on purpose.** The panel is `app.adi`,
> so every route to it goes through a name *this install* serves — and a broken `.adi` route is
> precisely the fault someone needs the fix for. An update offered only on a page you cannot
> load is an update that is not offered. `adi-mono` sits in `Contents/Resources` and needs
> nothing of ADI's own to be working.

A successful install swaps the bundle and then terminates and reopens the app, so the window
disappears and comes back as the new version; the row says so before it happens. The row is
hidden on a non-release flavour (there is one release channel and its artifact is `ADI.app` —
a dev build updating itself would swap the released bundle over its own), and on the *move me*
step (an update installs into `/Applications` wherever the running copy is, so from a disk image
it would update a different bundle and leave this window untouched).

**Something not working?** Marked with a ladybug, and carrying two buttons.

*Create report* runs `adi-mono diagnose`, writes an archive of everything that could explain a
fault, and reveals it in Finder (it becomes *Show in Finder* afterwards). It also says what the
collector already thinks is wrong, so a fixable problem need not be sent anywhere. See
**Diagnostic reports** below.

*Open an issue ↗* opens a **pre-filled** GitHub issue at `ADIIssuesURL` (`Info.plist`, canonical
value = the workspace `Cargo.toml`'s `repository`): a blank space to write in, then the ADI
version and flavour, the macOS version and the architecture slice actually running, the three
setup gates, every service's state, and the findings from the last report by name. Those are the
facts that decide a bug report and the ones nobody thinks to include — each one otherwise costs a
round trip.

The one thing the URL cannot carry is the archive: GitHub takes an attachment only from a drop
onto the form, so the draft ends by asking for it by filename. Both buttons sit under the text
rather than beside it — side by side on the title's line they do not fit 340pt, and shortening
either costs the word that says what it does.

> Two things about the URL are easy to break. `URLComponents` leaves a literal `+` alone in a
> query and the form reads it back as a *space*, so a version like `1.2.0+dev` arrives mangled —
> hence the post-encoding fixup to `%2B`, which is the only point where a real plus and an
> encoded space can still be told apart. And the body is capped (6000 chars): a prefill past
> what GitHub or the browser will accept presents as a button that opens a blank page.

## Diagnostic reports

`adi-mono diagnose` collects one archive of this machine's ADI state. It is what the window's
report button runs, and it can be run in a terminal on a Mac whose app will not open at all:

```bash
/Applications/ADI.app/Contents/Resources/adi-mono diagnose
adi-mono diagnose --out ~/Desktop            # somewhere else
adi-mono diagnose --json                     # what the app reads
```

It lands in `~/.adi/mono/reports/adi-report-<version>-<stamp>.zip` — the store rather than the
Desktop, because writing to `~/Desktop` raises a macOS file-access consent prompt, and a prompt
is one more thing to fail on a machine somebody is already reporting as broken.

Inside: `summary.txt` (versions, the three setup gates, every service, and the collector's own
reading of what looks wrong — read this first), `status.json`, `install.txt` (bundle path,
quarantine, code signature, Gatekeeper, architectures), `services.txt` (`launchctl print` per
job), `network.txt` (the resolver file, `scutil --dns`, a `dig` against the resolver, listening
sockets, and HTTP probes of the panel and the front door), `update.txt`, `store.txt`,
`environment.txt`, `logs/` (the last 256 KB of every `adi*.log`, including the root front
door's), `crash-reports/`, and `unified-log.txt`.

Two properties are load-bearing and worth not breaking:

- **It reads and changes nothing.** No service is started, stopped or reconfigured, so it is
  safe on a machine mid-incident — including one whose DNS is down, which is the case it exists
  for.
- **Secrets never enter it.** `secrets/`, the database, agent transcripts and the front door's
  TLS keys are listed in `store.txt` and never opened; only a fixed whitelist of config files is
  copied verbatim, and every line written is passed through a redactor first, so a key whose
  name says it carries a credential ships as `«redacted»`. The marker list deliberately spells
  out `authorization` rather than `auth`, because `codesign` reports the signing chain as
  `Authority=…` and that is the one line saying whether the bundle is genuine.

It replaces the pair of hand-written scripts that used to be airdropped to whoever was stuck
(`build/adi-diagnose.sh`, `build/adi-services-diagnose.sh`, both untracked). Those still have
one use this does not: a Mac where the app will not launch at all can still be asked to run the
CLI, but only the scripts do a foreground launch of the app binary to show why it dies.

## Architecture

The control logic is in Rust (`adi-core`), triggered through the `adi-mono` CLI; the
Swift app only triggers it and renders status.

```
crates/
  adi-core/            the command surface: Adi { enable, disable, status } and
                       Adi::dns() -> Dns { enable, disable, install_route, … }
    src/commands.rs      the Adi facade + the JSON status Report
    src/service.rs       the Service trait + report row types
    src/dns.rs           the DNS service (adi-dns config + .adi route + adi-hive front-door daemon)
    src/launchd.rs       write plist, bootstrap/bootout, is-loaded (talks to launchctl)
    src/status.rs        read adi-dns's status.json + PID liveness (kill -0)
    src/paths.rs         $HOME/<ADI_DIR>/mono file locations
  adi-cli/             the `adi-mono` binary — a thin argv adapter over adi-core

apps/macos/Sources/
  ADIApp.swift         @main — the dark Window (content-sized) + the panel Window
  ContentView.swift    the window: header, the step the install is on, the footer
  PanelWindow.swift    the panel's window: find bar and the single control panel page
  WebPanel.swift       the WKWebView: locked to app.<domain>, opens anything else in browser, JS panels
  CloseGuard.swift     asks before a panel window closes, or the app quits, over unsaved edits
  StatusLine.swift     the status dot + word, and the services switch
  DashboardButton.swift  the one filled button: Open control panel
  Maintenance.swift    the footer: the update row and the report-a-problem row
  Tokens.swift         design/tokens.css as Swift: colours, radii, spacing, type roles
  Controls.swift       the button style, dot, hairline, chip, field and code block
  Lucide.swift         GENERATED — the Lucide icons the app uses, drawn as SwiftUI paths
  ADILogo.swift        the mark, monochrome, drawn from Trefoil
  Trefoil.swift        the mark's geometry — the one Swift definition
  AppModel.swift       holds the last report + 2s refresh + isOn/busy + toggle
  Core.swift           the only bridge to core: runs `adi-mono`, decodes its JSON
  Models.swift         Codable mirror of `adi-mono status/update/diagnose --json`
apps/macos/
  Resources/Fonts/     Geist and Geist Mono (variable TTF, OFL) — bundled by build.sh
  lucide-gen.py        writes Sources/Lucide.swift (and the iOS copy) from crates/adi-ui/icons
  icon-gen.swift       renders the app icon (the coloured build of the mark); see below
  ADI.icns             the built app icon (Info.plist CFBundleIconFile = ADI)
```

### The design system, natively

The window is drawn to `design/DESIGN.md`, and the values come from `design/tokens.css` —
restated in `Sources/Tokens.swift` because a native app cannot import a stylesheet. Change a
value there first, then here. `Tokens.swift`, `Controls.swift` and `Lucide.swift` are the same
files in `apps/ios/AdiFleet`, so a fix lands in both by copying.

- **Type** is Geist, with Geist Mono for machine strings only. Both ship as variable TTFs in
  `Resources/Fonts`; `build.sh` copies the directory into the bundle and `Info.plist`'s
  `ATSApplicationFontsPath` registers it at launch. If registration fails the roles in
  `Tokens.swift` fall back to the system face rather than to nothing.
- **Icons** are Lucide and nothing else — no SF Symbols. `lucide-gen.py` writes the glyphs the
  apps use into `Lucide.swift` as their SVG markup, and `LucideShape` turns that into a `Path`
  at draw time (stroke 1.5 on the 24 grid, round caps). Add an icon by putting its name in the
  script's list and running it; the script refuses a path its parser cannot draw.
- **One orange per screen.** The panel button is the ready step's orange, unless an update is
  waiting — then *Update to X* takes it and the panel button becomes an ink fill.
- **The mark** in the window is monochrome — `Trefoil` at 52 / 74 / 100% of the ink. The
  coloured build (grey, orange, ink) is the app icon's alone.

**App icon** — `icon-gen.swift` draws the master PNG, and `build.sh --regen-icon` runs it
through `sips` + `iconutil` to rebuild `ADI.icns`. `build.sh` copies `ADI.icns` into the
bundle (Info.plist `CFBundleIconFile = ADI`). The icon is the coloured, flat build of the mark
on a paper tile; `ADI.icns` was last generated before that change and is redrawn by the next
`--regen-icon`.

The app polls `adi-mono status --json` (which reports each service's
`enabled`/`running`/`detail`) to drive the power button's on/off state and the status
word; the button toggles the whole platform (`adi-mono enable` / `disable`). `adi-mono`,
`adi-dns`, and `adi-hive` are bundled side by side in `Contents/Resources/` (adi-mono
resolves adi-dns and adi-hive as siblings; the `.adi` route + adi-hive front door are
the privileged bits installed once).

### Adding a service

Implement the `Service` trait in `adi-core` and register it in `Adi::services()`:

```rust
struct MyService;
impl Service for MyService {
    fn id(&self) -> &'static str { "myservice" }        // CLI namespace + report id
    fn name(&self) -> &'static str { "My Service" }
    fn label(&self) -> String { "family.adi.app.myservice".into() }  // launchd label
    fn status_path(&self) -> PathBuf { paths::support_dir().join("myservice/status.json") }
    fn log_path(&self) -> PathBuf { paths::logs_dir().join("adi-myservice.log") }
    fn program(&self) -> Vec<String> { /* write config, return argv */ }
    // optional: extra_actions, on_enable/on_disable, detail
}
```

No Swift changes — it appears in the menu with its own status line and enable/disable,
and (if you add a CLI subcommand) any extra actions.

### Why per-user LaunchAgents (not SMAppService LaunchDaemons)

Services here bind unprivileged ports, so they need no root to run, and a per-user
LaunchAgent works with **ad-hoc signing** today. An `SMAppService` LaunchDaemon
would require a Developer ID certificate + the app in `/Applications`. Any
privileged step (e.g. writing `/etc/resolver/adi`) is a single admin prompt.

## Known limitations (v1)

- **arm64 only** — the build targets the host arch. Universal: build the Rust
  binaries for both `aarch64`/`x86_64-apple-darwin`, `lipo`, and add both Swift
  `-target`s. (`release.sh` inherits this until the build goes universal.)
- **Enable/Disable is the on/off toggle** (bootstrap/bootout); no separate paused
  state yet.
- **DNS is the only service so far** — the registry is ready for more.
