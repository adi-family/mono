import AppKit
import SwiftUI

/// Bridges macOS `application(_:open:)` URL events into SwiftUI's `openWindow` environment,
/// buffering a cold-launch deep link until the first scene attaches its handler.
@MainActor
final class DeepLinkRouter {
    static let shared = DeepLinkRouter()

    private var openPanelURL: ((URL) -> Void)?
    private var pending: [URL] = []

    func attach(openPanelURL: @escaping (URL) -> Void) {
        self.openPanelURL = openPanelURL
        let queued = pending
        pending.removeAll()
        for url in queued {
            openPanelURL(url)
        }
    }

    func handle(_ urls: [URL]) {
        for url in urls {
            guard let target = Core.panelURL(forDeepLink: url) else { continue }
            NSApp.activate(ignoringOtherApps: true)
            if let openPanelURL {
                openPanelURL(target)
            } else {
                pending.append(target)
            }
        }
    }
}

final class ADIAppDelegate: NSObject, NSApplicationDelegate {
    func application(_ application: NSApplication, open urls: [URL]) {
        Task { @MainActor in
            DeepLinkRouter.shared.handle(urls)
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        CloseGuard.shouldQuit()
    }
}

/// A standard single-window macOS app: a small dark panel that controls the local ADI services
/// (see `ContentView`). The window sizes itself to its content, so it grows and shrinks with the
/// step it is on.
@main
struct ADIApp: App {
    @NSApplicationDelegateAdaptor(ADIAppDelegate.self) private var appDelegate
    @StateObject private var model = AppModel()
    @Environment(\.openWindow) private var openWindow

    init() {
        NSWindow.allowsAutomaticWindowTabbing = true
    }

    var body: some Scene {
        Window("ADI", id: "main") {
            ContentView(model: model)
                .onAppear {
                    DeepLinkRouter.shared.attach { url in
                        openWindow(id: PanelWindow.childSceneID, value: url)
                    }
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentSize)
        .handlesExternalEvents(matching: [])

        // The control panel, in the app (`PanelWindow`). A second `Window` rather than a
        // `WindowGroup`: there is one machine and one panel, so a second copy of it would only be
        // a second place for the same state to be — and `openWindow` on a `Window` already
        // brings the existing one forward, which is what pressing the button a second time means.
        //
        // Not shown at launch. The window above is the whole app until the install is set up, and
        // the panel is what pressing its one button opens.
        Window("Control panel", id: PanelWindow.sceneID) {
            PanelWindow(home: Core.panelURL)
        }
        .defaultSize(width: 1180, height: 800)
        // A title bar of its own — and it stays **AppKit's**, so double-click to zoom or minimise
        // (as that Mac is set to), drag, and the rest work because they are the real thing rather
        // than an imitation.
        //
        // `.hiddenTitleBar` is here for one of the two things it does: it makes SwiftUI *want* the
        // title bar transparent, which is what lets the window's own `--bg-side` show through
        // instead of the system's grey. Its other effect — `fullSizeContentView` — is the one that
        // breaks the gestures, because SwiftUI's hosting view then spans the band and claims every
        // click in it; `WindowChrome` takes that bit back out and keeps it out.
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentMinSize)
        .handlesExternalEvents(matching: [])
        // ⌘R, ⌘W, ⌘F, zoom, etc., on the menu bar (`PanelCommands`). Attached to this scene because
        // it is the window they are for, though a menu bar belongs to the app: the items are on it
        // whichever window is front, and it is `FrontPanel` — which knows the panel and whether it
        // has the keyboard — that decides what they do and whether they can be pressed.
        .commands { PanelCommands() }

        // Child windows opened from the panel (`target="_blank"`, `window.open`, or ⌘-click on an
        // `app.<domain>` link such as `/files?path=…`), and deep links (`adi://marketplace/install?...`).
        // Shares `WKWebsiteDataStore.default()` with the primary panel window so theme, sidebar width,
        // and machine selection carry across.
        WindowGroup("Control panel", id: PanelWindow.childSceneID, for: URL.self) { $url in
            PanelWindow(home: url ?? Core.panelURL, preferTab: true)
        }
        .defaultSize(width: 1180, height: 800)
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentMinSize)
        .handlesExternalEvents(matching: [])
    }
}
