# ADI Capture — Browser & App Screenshot Plugin

Select any element or drag any portion of a web page, take a crisp Retina screenshot, and **create an ADI task** (default), **copy it to your clipboard**, or **send it to an ADI chat** (an existing agent thread, a custom chat room, or a new agent conversation).

One shared TypeScript codebase builds for all four targets:
- **Chrome / Chromium** (`dist/chrome/`) — Manifest V3
- **Mozilla Firefox** (`dist/firefox/`) — Manifest V3 (`browser_specific_settings.gecko`)
- **Safari** (`dist/safari/` + `dist/ADI Capture.appex`, embedded inside `ADI.app/Contents/PlugIns/`)
- **ADI.app & Primary UI** (`dist/app/capture-overlay.js`, integrated natively into `apps/macos` via `WKWebView.takeSnapshot` and into `apps/primary-ui`)

## Build & Test

```bash
cd apps/browser-extension
bun run build               # builds chrome, firefox, safari, and app overlay
bun test                    # runs unit tests
bun run build:safari-appex  # builds Safari Web Extension .appex (macOS)
```

## Installing Locally

- **Chrome / Brave / Arc / Edge**: Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and pick `apps/browser-extension/dist/chrome`.
- **Firefox**: Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and pick `apps/browser-extension/dist/firefox/manifest.json`.
- **Safari**: Build `ADI.app` (`apps/macos/build.sh` automatically embeds `ADI Capture.appex` into `ADI.app/Contents/PlugIns/`), launch `ADI.app`, then enable **ADI Capture** in **Safari → Settings → Extensions**. (For unsigned local builds, enable **Safari → Develop → Allow Unsigned Extensions**.)
- **ADI.app**: Press `⇧⌘E` (or **View → Capture Element…**) in any Control Panel window, or click the Capture button in the top bar / Command Palette (`⌘K`).

## Controls

- **Element / Area switch** (`Tab` or toolbar toggle): switch between picking a DOM element and dragging a freehand portion of the page
- **Hover** (Element mode): highlight element under cursor
- **↑ / ↓** (Element mode): expand to parent element / return to child element
- **Drag** (Area mode, or drag / Shift+Drag in Element mode): select any rectangular portion of the page
- **Click / Enter** (Element mode): take screenshot and open Create task / Copy / Send to chat modal
- **Shortcuts**: `Alt+Shift+E` (`⌥⇧E`) starts Element capture, `Alt+Shift+A` (`⌥⇧A`) starts Area capture
- **⌘Enter / Ctrl+Enter**: create the ADI task (or send to chat when in Send to chat tab)
- **Esc**: cancel
