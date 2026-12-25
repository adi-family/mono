import AppKit
import Combine
import SwiftUI

/// The panel window as the **menu bar** sees it: the page it holds, and whether it is the window
/// in front.
///
/// One shared object rather than a focused value, which is what this should have been.
/// `.focusedSceneValue` with `@FocusedValue` is the documented way to let a menu act on the window
/// holding the keyboard, and here it never delivers: measured with the panel window key and its
/// scene in front, the value arrived at the `Commands` body as nil — *Reload* stayed greyed out —
/// and taking the `WKWebView` out of the window did not change it. SwiftUI publishes a focused
/// value for a scene whose content holds *focus*, and nothing in a window that is one web view
/// ever takes it.
///
/// A single shared object is honest here in a way it would not be in an app of many windows: the
/// panel is a `Window` scene and not a `WindowGroup`, so there is exactly one of it — one machine,
/// one panel (`ADIApp`).
///
/// Not `@MainActor`, for the same reason `WebPanel` is not: everything that touches it is on the
/// main thread already, and the annotation would only spread through the views that set it.
final class FrontPanel: ObservableObject {
    static let shared = FrontPanel()

    /// The panel while its window is open, and nil once it is closed.
    @Published private(set) var panel: WebPanel?

    /// Whether the panel is the window the keyboard is talking to.
    @Published private(set) var isFront = false

    /// Held for as long as the window is: keeps the menu in step with the page.
    private var page: AnyCancellable?

    private init() {}

    /// Called by `PanelWindow` as its window opens, closes, and takes or loses the keyboard.
    ///
    /// `opened` takes the keyboard state rather than assuming it: a window that comes up key emits
    /// no *change* for `front` to catch, and ⌘R would stay greyed out until you clicked away from
    /// the window and back.
    func opened(_ panel: WebPanel, front: Bool) {
        guard front || self.panel == nil else { return }
        attach(panel, front: front)
    }

    func closed(_ panel: WebPanel) {
        guard self.panel?.id == panel.id else { return }
        page = nil
        self.panel = nil
        isFront = false
    }

    func front(_ panel: WebPanel, isFront: Bool) {
        if isFront {
            attach(panel, front: true)
        } else if self.panel?.id == panel.id {
            self.isFront = false
        }
    }

    private func attach(_ panel: WebPanel, front: Bool) {
        if self.panel?.id != panel.id {
            self.panel = panel
            page = panel.objectWillChange.sink { [weak self] _ in
                self?.objectWillChange.send()
            }
        }
        isFront = front
    }

    /// The page a keystroke means, when the panel window is in front.
    private var active: WebPanel? { isFront ? panel : nil }

    func close() {
        NSApp.keyWindow?.performClose(nil)
    }

    func openNewTab() {
        active?.onOpenWindow?(Core.panelURL)
    }

    func openInDefaultBrowser() { active?.openInDefaultBrowser() }
    func captureElement() { active?.startElementCapture() }
    func reload() { active?.reload() }
    func reloadFromOrigin() { active?.reloadFromOrigin() }

    // MARK: where the page has been

    var canGoBack: Bool { active?.canGoBack ?? false }
    var canGoForward: Bool { active?.canGoForward ?? false }

    func goBack() { active?.goBack() }
    func goForward() { active?.goForward() }

    // MARK: how big it is

    /// Every zoom item wants the same thing: a page in front to apply to.
    var hasPage: Bool { active != nil }
    var zoomed: Bool { active?.zoomed ?? false }

    func zoomIn() { active?.zoomIn() }
    func zoomOut() { active?.zoomOut() }
    func resetZoom() { active?.resetZoom() }

    // MARK: find

    func startFind() { active?.startFind() }

    /// *Find Next* / *Find Previous* mean nothing until something has been looked for, and a ⌘G
    /// that silently did nothing would read as broken rather than as empty.
    var canFindAgain: Bool { !(active?.query.isEmpty ?? true) }

    func findNext() { active?.find() }
    func findPrevious() { active?.find(backwards: true) }
}

/// The keystrokes the panel window answers, as menu items.
///
/// The app's scenes are `Window`s rather than a `WindowGroup`, and SwiftUI gives such an app no
/// File menu and no Close item at all until something asks for one — so ⌘W was an unbound
/// keystroke that did nothing. `replacing: .saveItem` takes the slot SwiftUI keeps its own Close
/// in and leaves the File menu with exactly one ⌘W.
struct PanelCommands: Commands {
    var body: some Commands {
        // File › New Tab (⌘T).
        CommandGroup(replacing: .newItem) {
            NewTabCommand()
        }
        // File › Open in Browser and Close Window / Tab.
        CommandGroup(replacing: .saveItem) {
            OpenInBrowserCommand()
            Divider()
            CloseCommand()
        }
        // View › Back, Forward, Reload, Zoom, Capture Element.
        CommandGroup(after: .toolbar) {
            BackCommand()
            ForwardCommand()
            Divider()
            ReloadCommand()
            HardReloadCommand()
            Divider()
            ZoomCommands()
            Divider()
            CaptureElementCommand()
        }
        // Edit › Find, where every Mac app has kept it.
        CommandGroup(after: .textEditing) { FindCommands() }
    }
}

/// ⌘T. Opens a new native macOS tab at the control panel home.
private struct NewTabCommand: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("New Tab") { panel.openNewTab() }
            .keyboardShortcut("t", modifiers: .command)
            .disabled(!panel.isFront)
    }
}

/// Opens the current control panel page in the default browser.
private struct OpenInBrowserCommand: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Open in Browser") { panel.openInDefaultBrowser() }
            .disabled(!panel.hasPage)
    }
}

/// ⌘W. Closes the key window.
private struct CloseCommand: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Close Window") { panel.close() }
            .keyboardShortcut("w", modifiers: .command)
    }
}

/// ⌘R. Disabled off the panel, where there is no page to reload.
private struct ReloadCommand: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Reload") { panel.reload() }
            .keyboardShortcut("r", modifiers: .command)
            .disabled(!panel.isFront)
    }
}

/// ⇧⌘R. Reload ignoring cache.
private struct HardReloadCommand: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Reload Ignoring Cache") { panel.reloadFromOrigin() }
            .keyboardShortcut("r", modifiers: [.command, .shift])
            .disabled(!panel.isFront)
    }
}

/// ⌘[ and ⌘]. **Only** those, and not ⌘← / ⌘→ as well, which browsers also take: those two are
/// *move to the start / end of the line* in every text field on the Mac, and this window has a
/// text field in it (the find bar).
private struct BackCommand: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Back") { panel.goBack() }
            .keyboardShortcut("[", modifiers: .command)
            .disabled(!panel.canGoBack)
    }
}

private struct ForwardCommand: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Forward") { panel.goForward() }
            .keyboardShortcut("]", modifiers: .command)
            .disabled(!panel.canGoForward)
    }
}

/// ⌘+, ⌘− and ⌘0, on a browser's ladder of stops rather than a multiplier per press.
private struct ZoomCommands: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Actual Size") { panel.resetZoom() }
            .keyboardShortcut("0", modifiers: .command)
            .disabled(!panel.zoomed)
        Button("Zoom In") { panel.zoomIn() }
            .keyboardShortcut("+", modifiers: .command)
            .disabled(!panel.hasPage)
        Button("Zoom Out") { panel.zoomOut() }
            .keyboardShortcut("-", modifiers: .command)
            .disabled(!panel.hasPage)
    }
}

/// ⇧⌘E — select an element on the current panel page, screenshot it, and copy or send to ADI chat.
private struct CaptureElementCommand: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Capture Element…") { panel.captureElement() }
            .keyboardShortcut("e", modifiers: [.command, .shift])
            .disabled(!panel.hasPage)
    }
}

/// ⌘F, ⌘G, ⇧⌘G — find, next, previous.
private struct FindCommands: View {
    @ObservedObject private var panel = FrontPanel.shared

    var body: some View {
        Button("Find…") { panel.startFind() }
            .keyboardShortcut("f", modifiers: .command)
            .disabled(!panel.hasPage)
        Button("Find Next") { panel.findNext() }
            .keyboardShortcut("g", modifiers: .command)
            .disabled(!panel.canFindAgain)
        Button("Find Previous") { panel.findPrevious() }
            .keyboardShortcut("g", modifiers: [.command, .shift])
            .disabled(!panel.canFindAgain)
    }
}
