# adi-family — project instructions

We value speed over stability — land completed work on `main` quickly, unless asked to
keep a branch. For code-changing agent tasks (especially when multiple runs execute in
parallel), isolate edits in a git worktree under `~/.adi/mono/work/<slug>` (branch
`wt/<slug>`, sharing `CARGO_TARGET_DIR=/Users/mgorunuch/adi-family/target`), then merge
back into `main`, rebuild/deploy, and remove the worktree once verified (or leave the
branch for review if `main` is dirty or conflicts).

## Build directories: which `target/` is which, and what `target/release` is load-bearing for

Two build directories, on purpose. **Cargo takes one exclusive lock per build directory**, so
everything sharing one queues: measured 2026-09-09, a one-line edit to a webapp page took
**15m13s** end to end of which rustc was **21.06s**, with `Blocking waiting for file lock on
build directory` printed one line above `Compiling`. Cargo's own "Finished in Xm" *includes* that
wait, so from the inside it reads as a slow compiler rather than a queue.

| directory | who builds there |
| --- | --- |
| `~/adi-family/target` | every `cargo` you run here, `scripts/build-app.sh`, packaging, and the `dev-api` service (`cargo run -p adi-app`) |
| `~/.cache/adi/target-trunk` | **only** the two `trunk serve` services, `dev-ui` and `ui-playground` — `CARGO_TARGET_DIR` is set on them in `~/.adi/mono/projects/adi/.adi/hive.yaml` (*not* `~/adi-family/.adi/hive.yaml`, which does not exist, whatever `devui`'s help says) |

**On macOS, `target` is a symlink to `target.noindex/`**, so Spotlight leaves the build output alone
(`scripts/target-noindex.sh`, applied by the post-checkout hook, `scripts/install-hooks.sh` and
`scripts/build-app.sh`). Every `target/…` path below still resolves. `cargo clean` removes only the
link; the next run of the script deletes the orphaned `target.noindex/` and relinks, or
`rm -rf target.noindex` for a full clean right away.

Consequences worth knowing before they surprise you:

- `cargo build -p adi-webapp --target wasm32-unknown-unknown` from the repo root builds in
  `target/`, which shares **nothing** with dev-ui's cache — so it is a cold wasm build, and it
  does not warm the panel's loop either. `export CARGO_TARGET_DIR=~/.cache/adi/target-trunk`
  first if that is what you wanted.
- The two trunk services share one dir so they reuse each other's dependency artifacts instead
  of duplicating ~15 GB. They rebuild on disjoint edits, so they collide only on a cold start —
  when they do, the second one prints the lock message and waits. Splitting them is one more
  line in that hive.yaml if it ever matters.
- The pre-commit hook builds and runs `adi-structs` in `target/hooks` (about 45 MB), so a commit
  never queues behind a build.
- rust-analyzer already runs its `cargo check` in `target/flycheck0`, which is its own build
  directory and its own lock. To take the rest of an IDE out of the shared dir, give it
  `CARGO_TARGET_DIR` in its own environment (`"rust-analyzer.cargo.targetDir": true` for RA;
  the JetBrains Rust plugin has no repo-level knob, so it goes in the IDE's Cargo env).

**`cargo clean --target <triple>` deletes the ENTIRE target directory.** Verified on cargo
1.92.0 with a throwaway crate: it prints `Removing …/target` and takes the lot — `--target` is
honoured only alongside `-p <spec>` (`cargo clean -p adi-app --target x86_64-pc-windows-gnu` is
correctly scoped). To drop one triple's artifacts, `rm -rf target/<triple>`.

That matters more than a lost cache, because **three live services run binaries out of
`target/release`**:

- `~/.local/bin/adi-mono` → `target/release/adi-mono`. Delete it and the `adi-mono` CLI is gone
  machine-wide, which takes every agent's tools with it (`adi-knowledge` is a shim that execs
  it). `/Applications/ADI.app/Contents/Resources/adi-mono` is the stopgap.
- the `app.adi` LaunchAgent runs `target/release/adi-app` (see below).
- the `llm-gateway` service runs `target/release/adi-llm-gateway`, and it is `restart: always` —
  it is the endpoint every model client on this machine is pointed at.

A running process survives its binary being unlinked, so this breaks nothing until the next
restart. Rebuild what you removed (`cargo build --release -p adi-cli -p adi-llm-gateway`) rather
than leaving that for whoever restarts first.

## Deploying `app.adi`: restart, don't just warn

When a change needs a service restart to take effect, **land the deploy yourself** —
don't stop at warning that the running copy is stale.

**How `app.adi` is wired (know this before touching it):**

- The control panel is `adi-app`, run by an **unprivileged per-user `LaunchAgent`**
  — label `family.adi.app.control-panel`, plist at
  `~/Library/LaunchAgents/family.adi.app.control-panel.plist` (user-owned, editable,
  `KeepAlive` + `RunAtLoad`). It runs `adi-app 8000` **as the user** on
  `127.0.0.1:8000`. Restarting it needs **no sudo**.
- A separate **root** front door (`adi-hive`, from `hive-frontdoor.yaml`) binds `:80`
  and *proxies* `app.adi` → `127.0.0.1:8000`. Never confuse the two; never restart
  the front door for an app deploy.

**Build:** `(export ADI_VERSION="$(scripts/version.sh)"; scripts/build-app.sh && cargo build
--release -p adi-cli)`, in a subshell because `version.sh` trusts an `ADI_VERSION` left over
from an earlier build. `build-app.sh` builds the React UI, then `adi-app`, `adi-channelsd` and
`adi-mcpd`; the last command builds the `adi-mono` CLI. Do not replace it with a bare
`cargo build --release -p adi-app`: that stamps the binary `0.1.0` and leaves the two daemons,
one of which launches agent runs, on old code.

**⚠️ You (probably) cannot write into `/Applications/ADI.app`.** It's a signed,
notarized bundle, so macOS **App Management** protection blocks modifying
`…/Contents/Resources/adi-app` — you get `Operation not permitted` **even under
`sudo`** (it's a TCC check on the *terminal*, which root doesn't override). A bundle
swap only works if the user first grants their terminal *App Management* (System
Settings → Privacy & Security → App Management), then re-runs the `! sudo cp … && sudo
mv …` swap. Offer that, but don't assume it.

**Working local deploy (no sudo, no bundle write) — repoint the LaunchAgent at the
fresh binary:**

1. Back up the plist:
   `cp ~/Library/LaunchAgents/family.adi.app.control-panel.plist <scratch>/cp.plist.bak`
2. Edit `ProgramArguments[0]` in that plist from the bundle path to
   `/Users/<you>/adi-family/target/release/adi-app` (keep the `8000` arg).
3. Reload, because the plist changed: `launchctl bootout gui/$(id -u)/family.adi.app.control-panel
   2>/dev/null; sleep 2; launchctl bootstrap gui/$(id -u)
   ~/Library/LaunchAgents/family.adi.app.control-panel.plist` — `bootout` also kills the old
   process; `RunAtLoad` starts the new one. The `sleep` matters: `bootstrap` straight after
   `bootout` fails with `Bootstrap failed: 5: Input/output error` and leaves `app.adi` on 502
   until you bootstrap again.
4. **Verify through the front door**, not just the port:
   `curl -sk https://app.adi/api/health` and confirm a *new* endpoint your change added
   returns `200` (e.g. `curl -o /dev/null -w '%{http_code}' -k https://app.adi/api/<new>`).

Caveat: this runs the **repo dev binary**, not the bundle. It survives reboots and
app relaunches (`adi up` won't rewrite the plist while the service is loaded), but an
explicit `adi enable` / disable→enable (or `cargo clean` removing the path) reverts to
the old bundle binary. To revert deliberately: restore the backed-up plist + reload.

**Restarting after a rebuild.** The plist already points at `target/release/adi-app`, so
nothing needs reloading:
`launchctl kickstart -k gui/$(id -u)/family.adi.app.control-panel`. It is one request that
launchd completes by itself, and it cannot hit `adi-hive` the way a `pkill` pattern can. Then
compare the version in `https://app.adi/api/health` with `scripts/version.sh`: `0.1.0` means the
binary was built without `ADI_VERSION`. (`http://app.adi` only redirects, so plain `curl` on it
prints nothing.)

**The one exception is ADI DNS (`adi.hive`)** — never stop, kill, or restart it; if a
task seems to require that, ask first. Everything here is about the `app` /
front-door services.

**On a Linux host, the same service is `family.adi.app.control-panel.service`**
(`systemd --user`, see `apps/linux/README.md`) — `systemctl --user restart
family.adi.app.control-panel.service` in place of the launchd bootout/bootstrap
above. **If you are an agent run on a machine where that service is what's hosting
your own tool-call connection, restarting it kills the connection mid-run** — you
will not get to observe the result or finish verifying. Do the restart as your
*last* action, after everything else (tests, review, commit) is done, not as a step
you then continue past.

## Finding duplicated code: `adi-mono indexer clones`

This repo carries its own code index (`crates/adi-indexer`). Besides symbol/full-text/semantic
search it fingerprints the **shape** of every symbol — the parse tree with identifiers and literal
values stripped out — so copy-paste is findable however thoroughly it was renamed, and across
languages.

**Reach for this before hand-rolling a duplication hunt with grep.** Index once, then queries are
instant.

```bash
adi-mono indexer index                                # build/refresh; rebuilds itself if stale
adi-mono indexer clones --min-nodes 40                # groups with identical shape
adi-mono indexer clones --min-nodes 60 --distance 8   # + copies that have since drifted
adi-mono indexer similar <symbol>                     # what *means* something like this
adi-mono indexer similar <symbol> --structural        # what *looks* like this
```

Every subcommand takes `--json` and `--path`. As of this writing the tree has **70 exact groups
(169 symbols)** at `--min-nodes 40`, and 237 groups (792 symbols) at `--min-nodes 60
--distance 8`.

Reading the output:

- `--min-nodes` is a floor on symbol size in parse-tree nodes, and it is load-bearing: below ~40
  every codebase has thousands of accessors that share a shape and mean nothing by it. Raise it
  to cut noise.
- `--distance` is bits of a 64-bit simhash — 0 is identical, unrelated code sits near 32, so only
  single digits are useful. Distance is meaningless on small symbols; pair it with a higher
  `--min-nodes`.
- Containers (modules, classes, traits) are excluded by default — a container's shape is just its
  children's concatenated. `--all-kinds` if you really want them.
- A bare method name works (`row_to_symbol` finds `SqliteStorage::row_to_symbol`).

**A confirmed clone is not automatically a refactor — read the pair before touching it.** The
~37 Leptos `*_view` functions that cluster together share a shape only because that is what
`view!` expands to, and merging them would be actively wrong. Nor does the per-language
`is_primitive_type` / `is_builtin` family in `adi-indexer/src/lang/*` mean anything by its shared
shape: each is a `matches!` over a different language's keywords. The tool finds candidates;
judgment is still yours.

**And a merged clone often still groups, smaller.** `get_transitive_callers` /
`get_transitive_callees` in `graph.rs` were identical 31-line BFS twins; they now share one
`transitive` walker and are three-line wrappers around it — still a group, at 47 nodes instead of
189. Two named entry points into one implementation is the floor, not a finding. Read the node
count, not just the group.

### The Rust-only counterpart: `adi-clone-lint`

`lints/adi-clone-lint` asks the same question as a **rustc lint**, over HIR instead of
tree-sitter. Warn-only, never denies.

```bash
cargo dylint --lib adi_clone_lint --workspace
cargo dylint --lib adi_clone_lint -- -p adi-indexer
```

Use it, rather than the indexer, when you want the *extent* of a duplication and a list of what
differs between the copies. It reports runs of statements rather than whole symbols — so the
shared stretch of two otherwise-different functions is findable — and because rustc has already
resolved every identifier, the renaming it reports is proved from `Res::Local` rather than
guessed: `sum` stands where `acc` stands, `100` becomes `200`.

Use the indexer instead when you need the whole tree at once or a language other than Rust: a
rustc lint runs per crate, so duplication whose halves live in two crates is invisible to it.

It is pinned to `nightly-2025-12-04` and is **its own workspace root** — never add it to
`members`, and never run it expecting the tree's stable toolchain. Tune it in `dylint.toml` at
the repo root (`min_nodes` is the knob that matters); `ADI_CLONE_LINT_DEBUG=1` dumps every
candidate fragment and group, which is the only way to tell a finding that was suppressed from
one that was never a candidate. As of this writing the tree reports **339 findings** — 113
identical, 53 renamed, 173 near — a third of them in `adi-webapp`, where Leptos `view!` shape is
duplication the lint is right about and you should leave alone.

If you change *what* gets indexed or *how* the embedded text is built, bump
`cache::SCHEMA_VERSION` **and** `indexer::PIPELINE_VERSION`. Both incremental layers key on file
content, so a change to the crate is invisible to them: skip the bump and a full reindex returns
in seconds with the old data and no error at all.

## Comments

The standard every comment in this tree is held to: **a comment earns its place by saying what
the code cannot.** Not what the line does (the line says that, and never goes stale) — the
reason, the alternative that was tried, the constraint somebody else's API imposes, the bug the
line exists to prevent.

For inline `//` comments the bar is higher still: keep one only where a reader would
otherwise get the line **wrong** — another system's behaviour, a past bug, an ordering or
concurrency hazard, a deliberate non-idiom, a magic value. Explanation that merely helps
belongs in the module header or the item's own doc. In `crates/adi-agents` that works out
at one inline comment per ~36 lines of code.

Two checks worth running after any refactor, because a comment left behind by a moved
function is a trap no compiler catches:

```bash
cargo doc -p <crate> --no-deps      # unresolved intra-doc links = dead references
```

and a grep for backticked identifiers in comments that match no definition in the tree.

## Building an app (dashboard)

The recommended shape of every app under `~/.adi/mono/dashboards/<id>/`. The short version:

- **Three entry points, one origin**: `frontend/` at `/`, `backend/` at `/api`, and — for home-screen
  widgets — `widget/` at `/widget`, each its own hive service on the same host. Relative URLs only.
- **Widgets are declared in `config.toml`**: `[widget.<id>]` with `name`, `url` (a path such as
  `/widget/<id>`, never an address) and `size` (`small` | `medium` | `large` | `half`). The page is
  `widget/<id>.html`; it links `/widget/tokens.css` rather than copying the palette.
- **`hive.yaml` uses relative paths**: `working_dir: .`, which adi-hive resolves against the app's
  directory, not `.adi/`. `..` would point at the dashboards root, and nothing would start.

## The design system: `design/DESIGN.md`

Every UI surface — the control panel, the mesh client, the landing, the native apps, the pages
the front door renders — follows `design/DESIGN.md`, drawn from one token file,
`design/tokens.css`. Read the rulebook fully before touching a screen; its §7 checklist is what
"done" means and its §8 Never/Always list is law (one orange per screen, sentence case, mono
only for machine strings, no cards around tables, no shadows, Lucide only).

- **Tokens** live once, in `design/tokens.css`; adi-css `@use`s it, adi-ui inlines it through
  Tailwind, the mesh client links it, the landing keeps a copy. Never restate a hex.
- **Icons**: `scripts/lucide.sh add <name>` fetches a Lucide SVG into `crates/adi-ui/icons/`;
  `adi-ui`'s build script turns the directory into `adi_ui::Lucide`; draw it with
  `adi_ui::Icon` (stroke 1.5, sizes 14/16/20/24). No inline SVG paths, no Unicode glyph icons.
- **Fonts**: `scripts/fonts.sh` refreshes the self-hosted Geist / Geist Mono / Bricolage subsets
  in `crates/adi-ui/fonts/`.
