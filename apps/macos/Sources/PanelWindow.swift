import SwiftUI

/// The control panel, in a window of the app's own rather than in whatever browser the Mac opens
/// `.adi` links with.
///
/// The panel is a web app served by `adi-app` over the local front door, and this is that page in a
/// `WKWebView` (`WebPanel`). There are no tabs and no address bar: this window stays on
/// `app.<domain>`, and any link or navigation to another page opens in a new tab in the default
/// browser.
struct PanelWindow: View {
    /// The scene id. `AppModel` asks for the panel and `ContentView` opens it, so the name has to
    /// be one constant rather than a string typed in both places.
    static let sceneID = "panel"
    /// Child panel windows opened when a page requests a new tab (`target="_blank"` / `window.open`)
    /// for an `app.<domain>` URL.
    static let childSceneID = "panel-child"

    @StateObject private var panel: WebPanel
    private let preferTab: Bool

    /// `.key` while this window has the keyboard, `.active`/`.inactive` otherwise — the one thing
    /// the menu bar has to know that the window does not tell it by existing.
    @Environment(\.controlActiveState) private var active
    @Environment(\.openWindow) private var openWindow

    init(home: URL, preferTab: Bool = false) {
        _panel = StateObject(wrappedValue: WebPanel(home: home))
        self.preferTab = preferTab
    }

    var body: some View {
        VStack(spacing: 0) {
            // Above the page, the way Safari's is — not floating over the page's top-right corner,
            // which is where a browser puts it to avoid reflowing a document it does not own. This
            // window owns its layout, and a band that pushes the page down never covers the thing
            // being searched for.
            if panel.finding {
                FindBar(panel: panel)
                Hairline()
            }
            Page(panel: panel)
        }
        .navigationTitle(panel.label)
        .frame(minWidth: 720, minHeight: 480)
        .background(ADI.bg)
        .background(WindowChrome(panel: panel, preferTab: preferTab))
        .preferredColorScheme(.dark)
        // What ⌘R, ⌘W, ⌘F, zoom, etc. act on, and when (`PanelCommands`). The window tells the
        // menu bar it is here rather than the menu bar going looking: `controlActiveState` is
        // `.key` exactly while this window has the keyboard.
        .onAppear {
            // Only the action is captured. A bare `openWindow` means `self.openWindow`, and this
            // view holds the panel: the panel would keep itself alive through its own closure, and
            // with it the page and its web content process long after the window has closed.
            panel.onOpenWindow = { [openWindow] url in
                openWindow(id: PanelWindow.childSceneID, value: url)
            }
            FrontPanel.shared.opened(panel, front: active == .key)
            // The main panel window comes back with the page it was closed with, edits included, and
            // its guard went when it closed. A window opened for the first time gets its own from
            // `WindowChrome`: the page is not in it yet.
            if let window = panel.webView.window { CloseGuard.post(at: window, for: panel) }
        }
        .onDisappear { FrontPanel.shared.closed(panel) }
        .onChange(of: active) { FrontPanel.shared.front(panel, isFront: $0 == .key) }
    }
}

/// ⌘F: find in this page.
///
/// **There is no "3 of 17".** The public API is `WKWebView.find(_:configuration:)`, whose
/// `WKFindResult` reports `matchFound` and nothing else; a count computed separately in JavaScript
/// would disagree with WebKit's own highlighting on shadow DOM, on hidden text and on a word split
/// across nodes — often enough that a wrong number is worse than no number. So the bar answers the
/// question it can answer honestly: found, or not found.
private struct FindBar: View {
    @ObservedObject var panel: WebPanel

    var body: some View {
        HStack(spacing: 8) {
            LucideIcon(icon: .search, size: .sm, label: "Find in page")
                .foregroundStyle(ADI.ink3)

            InlineField(text: $panel.query,
                        placeholder: "Find in page",
                        focus: panel.findFocus,
                        colour: missed ? ADI.err : ADI.ink,
                        submit: { _, backwards in panel.find(backwards: backwards) },
                        cancel: { panel.endFind() })
                .frame(maxWidth: 280, minHeight: 20)
                // As it is typed, which is what every browser does and what makes a search of a
                // long page worth starting before you have finished the word.
                .onChange(of: panel.query) { _ in panel.find() }

            if missed {
                Text("No matches")
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink3)
            }

            Spacer(minLength: 0)

            // ⇧↩ as well as the chevron, because a hand already on the keyboard for the query is
            // not going to reach for the mouse to step back one match.
            BarButton(icon: .chevronUp, label: "Previous match", enabled: searchable) {
                panel.find(backwards: true)
            }
            .keyboardShortcut(.return, modifiers: .shift)

            BarButton(icon: .chevronDown, label: "Next match", enabled: searchable) {
                panel.find()
            }

            Button("Done") { panel.endFind() }
                .buttonStyle(.adi(.quiet, .small))
                // Esc, which is how every find bar on this machine closes.
                .keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, 12)
        .frame(height: 40)
        .background(ADI.bgSide)
    }

    private var searchable: Bool { !panel.query.isEmpty }

    /// Looked for, and not there. Not the same as "nothing has been looked for yet", which is what
    /// an empty box is and which nothing should be red about.
    private var missed: Bool { panel.found == false && searchable }
}

/// The find bar's query input.
///
/// AppKit's `NSTextField` rather than SwiftUI's `TextField`, for one measured reason: at the moment
/// ⌘F is pressed the window's first responder is the `WKWebView`, and `@FocusState` moves focus
/// **within SwiftUI's own focus system** — it does not take the keyboard back from an AppKit view
/// that already holds it. Measured: with `.focused($focused)` set from `onAppear`, the first
/// responder was still the web view a full second later, so ⌘F opened a bar that could not be typed
/// into, and Escape had nothing to reach.
///
/// A text field can simply ask for the job. Its field editor is also the one place ⎋ and ↩ can be
/// caught while the box has the keyboard, which is where they matter.
private struct InlineField: NSViewRepresentable {
    @Binding var text: String
    let placeholder: String
    /// Bumped to mean *put the keyboard back in the box* — which is what a second ⌘F is for.
    let focus: Int
    /// Red while the query matches nothing; the field's own, because an `NSTextField` does not
    /// inherit SwiftUI's `foregroundStyle`.
    var colour: Color = ADI.ink
    /// ↩: what the box holds, and whether Shift was down — which for the find bar means the previous
    /// match.
    let submit: (String, Bool) -> Void
    let cancel: () -> Void

    func makeNSView(context: Context) -> NSTextField {
        let field = NSTextField(string: text)
        field.delegate = context.coordinator
        // Stated rather than assumed: a text field that is not editable also does not accept first
        // responder, and refusing the keyboard is indistinguishable from never being offered it.
        field.isEditable = true
        field.isSelectable = true
        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.placeholderString = placeholder
        field.font = Self.face
        field.lineBreakMode = .byTruncatingTail
        field.cell?.usesSingleLineMode = true
        return field
    }

    func updateNSView(_ field: NSTextField, context: Context) {
        // The coordinator calls back into *this* struct, and SwiftUI makes a new one every pass —
        // so it is handed the current one rather than keeping the one the view was made with.
        context.coordinator.owner = self
        if field.stringValue != text { field.stringValue = text }
        field.textColor = NSColor(colour)
        field.placeholderString = placeholder
        guard context.coordinator.taken != focus else { return }
        context.coordinator.taken = focus
        // A turn of the loop late, deliberately: on the pass that inserts the bar the field is not
        // in a window yet, and a first-responder request made then is dropped on the floor.
        DispatchQueue.main.async {
            field.window?.makeFirstResponder(field)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        var owner: InlineField
        /// The `focus` this has already acted on. `-1`, so the first pass always takes the keyboard.
        var taken = -1

        init(_ owner: InlineField) { self.owner = owner }

        func controlTextDidChange(_ note: Notification) {
            guard let field = note.object as? NSTextField else { return }
            owner.text = field.stringValue
        }

        /// ⎋ closes the box, ↩ submits it and ⇧↩ submits it backwards — through the field editor's
        /// own dispatch, which is what sees these keys while the box has the keyboard.
        func control(_ control: NSControl,
                     textView: NSTextView,
                     doCommandBy selector: Selector) -> Bool {
            switch selector {
            case #selector(NSResponder.cancelOperation(_:)):
                owner.cancel()
            case #selector(NSResponder.insertNewline(_:)),
                 #selector(NSResponder.insertLineBreak(_:)):
                owner.submit(textView.string, NSApp.currentEvent?.modifierFlags.contains(.shift) == true)
            default:
                return false
            }
            return true
        }
    }

    /// `ADI.TextStyle.row` is a SwiftUI `Font`, which an `NSTextField` cannot wear — the same face
    /// at the same size, in AppKit's currency.
    private static let face: NSFont = ADI.hasGeist
        ? NSFont(name: "Geist", size: 13.5) ?? .systemFont(ofSize: 13.5)
        : .systemFont(ofSize: 13.5)
}

/// The page that is open, and — over it — the reason it is not.
private struct Page: View {
    @ObservedObject var panel: WebPanel

    var body: some View {
        ZStack {
            WebViewHost(panel: panel)
            if let failure = panel.failure {
                unreachable(failure)
            }
        }
        .onAppear { panel.start() }
    }

    /// The page could not be loaded — the front door is down, the name does not resolve, the host
    /// refused. Over the page rather than beside it: what is underneath is the *previous* page, and
    /// leaving it there unmarked would say the navigation had worked.
    private func unreachable(_ message: String) -> some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .triangleAlert, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text("Cannot open this page")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text(message)
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 380)
            Button("Try again") { panel.reload() }
                .buttonStyle(.adi(.normal))
                .padding(.top, 4)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ADI.bg)
    }
}

/// One of the find bar's icon buttons.
private struct BarButton: View {
    let icon: Lucide
    let label: String
    var enabled = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            LucideIcon(icon: icon, size: .md, label: label)
        }
        .buttonStyle(.adi(.quiet, .small))
        .disabled(!enabled)
        .help(label)
    }
}

/// Keeps the title bar **AppKit's** while it wears the app's colour — which is the whole trick, and
/// took four wrong turns to find.
///
/// A title bar is worth more than the pixels it occupies: double-click to zoom or minimise (as that
/// Mac is set to), drag, the window menu. All of it comes free while AppKit owns the strip, and
/// none of it can be had once a view covers it — SwiftUI's hosting view claims every click in the
/// band it spans, and `allowsHitTesting(false)` does not give them back (measured: the hit is the
/// host, not the title bar).
///
/// So the band must be coloured *without* covering it, which is `titlebarAppearsTransparent` over a
/// window whose background is `--bg-side`. Each half needed a different fight:
///
/// * **The transparency** is `.hiddenTitleBar`'s doing, not this type's. Set by hand on an ordinary
///   window it is silently reverted — measured true at t+3s and false at t+6s, which is exactly how
///   a working setting looks like a broken one.
/// * **`fullSizeContentView`** comes with `.hiddenTitleBar` and is the half that hurts, so it is
///   removed here and kept out. With it gone the strip hit-tests as `NSThemeFrame` again.
/// * **The background colour** holds once set — it was never the problem, though it looked like it
///   while the transparency underneath kept flipping back.
private struct WindowChrome: NSViewRepresentable {
    static let tabbingIdentifier = "family.adi.panel"

    let panel: WebPanel
    let preferTab: Bool

    final class ObserverView: NSView {
        weak var panel: WebPanel?
        var preferTab = false
        private var observer: NSObjectProtocol?
        private var attachedWindowID: ObjectIdentifier?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let observer {
                NotificationCenter.default.removeObserver(observer)
                self.observer = nil
            }
            guard let window else { return }
            WindowChrome.apply(to: window)
            if let panel { CloseGuard.post(at: window, for: panel) }
            observer = NotificationCenter.default.addObserver(
                forName: NSWindow.didUpdateNotification, object: window, queue: .main
            ) { [weak self] note in
                guard let window = note.object as? NSWindow else { return }
                WindowChrome.apply(to: window)
                // Again, in case SwiftUI sets the window's delegate later than its views. Not on a
                // closed window, though: the main one stays around with its page, and ⌘Q would ask
                // about a window nobody sees.
                if window.isVisible, let panel = self?.panel { CloseGuard.post(at: window, for: panel) }
            }
            let id = ObjectIdentifier(window)
            if preferTab, attachedWindowID != id {
                attachedWindowID = id
                DispatchQueue.main.async { [weak window] in
                    guard let window else { return }
                    WindowChrome.apply(to: window)
                    WindowChrome.attachToTabGroupIfNeeded(window)
                }
            }
        }

        deinit {
            if let observer {
                NotificationCenter.default.removeObserver(observer)
            }
        }
    }

    func makeNSView(context: Context) -> ObserverView {
        let view = ObserverView()
        view.panel = panel
        view.preferTab = preferTab
        return view
    }

    func updateNSView(_ view: ObserverView, context: Context) {
        view.panel = panel
        view.preferTab = preferTab
        if let window = view.window {
            Self.apply(to: window)
        }
    }

    /// Merge a newly opened child panel window into the frontmost existing panel window as a
    /// native macOS tab, so opening a file link from chat lands in a tab rather than a floating
    /// window (while still allowing the user to tear any tab out into its own window).
    private static func attachToTabGroupIfNeeded(_ window: NSWindow) {
        if (window.tabGroup?.windows.count ?? 0) > 1 { return }
        guard let host = NSApp.orderedWindows.first(where: {
            $0 !== window && $0.isVisible && $0.tabbingIdentifier == Self.tabbingIdentifier
        }) else {
            return
        }
        Self.apply(to: host)
        host.addTabbedWindow(window, ordered: .above)
        host.tabGroup?.selectedWindow = window
        window.makeKeyAndOrderFront(nil)
    }

    /// Only what has drifted, because this runs on every window update and assigning either one
    /// unconditionally would invalidate the title bar continuously.
    private static func apply(to window: NSWindow?) {
        guard let window else { return }
        // The content view must NOT span the title bar: that is what hands the band's clicks to
        // SwiftUI and takes double-click-to-zoom away. Removed here rather than avoided at the
        // scene, because the same modifier that brings it also brings the transparency the colour
        // depends on.
        if window.styleMask.contains(.fullSizeContentView) {
            window.styleMask.remove(.fullSizeContentView)
        }
        // Belongs to `.hiddenTitleBar`; asserted anyway so the intent is stated where the colour is.
        if !window.titlebarAppearsTransparent {
            window.titlebarAppearsTransparent = true
        }
        if window.tabbingMode != .preferred {
            window.tabbingMode = .preferred
        }
        if window.tabbingIdentifier != Self.tabbingIdentifier {
            window.tabbingIdentifier = Self.tabbingIdentifier
        }
        let surface = NSColor(ADI.bgSide)
        if window.backgroundColor != surface {
            window.backgroundColor = surface
        }
        if !window.isMovableByWindowBackground {
            window.isMovableByWindowBackground = true
        }
    }
}

/// The `WKWebView`, in SwiftUI.
///
/// The view is made by `WebPanel` rather than here: a representable that made its own would hand
/// SwiftUI a fresh, blank page on every body rebuild, losing the history, the scroll position and
/// anything half-typed into the panel.
private struct WebViewHost: NSViewRepresentable {
    let panel: WebPanel

    func makeNSView(context: Context) -> some NSView { panel.webView }
    func updateNSView(_ view: some NSView, context: Context) {}
}
