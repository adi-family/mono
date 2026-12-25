import AppKit

/// Asks before a panel window closes, or the app quits, over unsaved edits (`WebPanel.askToLeave`).
///
/// ⌘W, the red button, a tab's ⨯ and *Close Other Tabs* all end in the same call to the window's
/// delegate, `windowShouldClose`. That delegate is SwiftUI's own: it always agrees, and SwiftUI has
/// no hook to say otherwise before macOS 15. So this stands in front of it while the window is open,
/// answers that one call, and hands every other one on.
final class CloseGuard: NSObject {
    /// By window. A window does not keep its delegate alive, so something else has to.
    private static var posted: [ObjectIdentifier: CloseGuard] = [:]

    private let panel: WebPanel

    /// SwiftUI's delegate, held rather than weak: AppKit notes once which calls a delegate answers
    /// and goes on making them, and one this could no longer hand on would be a crash.
    private let original: NSWindowDelegate

    private init(panel: WebPanel, original: NSWindowDelegate) {
        self.panel = panel
        self.original = original
    }

    /// For a window that opens, and harmless for one that has its guard. One without a delegate is
    /// left alone: SwiftUI is not done with it yet.
    static func post(at window: NSWindow, for panel: WebPanel) {
        guard let original = window.delegate, !(original is CloseGuard) else { return }
        let closeGuard = CloseGuard(panel: panel, original: original)
        posted[ObjectIdentifier(window)] = closeGuard
        window.delegate = closeGuard
    }

    /// ⌘Q. The pages of the open windows are asked one after another, and the first *Stay* keeps the
    /// app running.
    static func shouldQuit() -> NSApplication.TerminateReply {
        let panels = NSApp.windows.compactMap { ($0.delegate as? CloseGuard)?.panel }
        guard !panels.isEmpty else { return .terminateNow }
        // On the next turn of the run loop: a page that has crashed answers on the spot, and AppKit
        // promises to hear a reply only once it has been told `.terminateLater`.
        RunLoop.main.perform(inModes: [.common]) {
            ask(panels[...]) { NSApp.reply(toApplicationShouldTerminate: $0) }
        }
        return .terminateLater
    }

    private static func ask(_ panels: ArraySlice<WebPanel>, then answer: @escaping (Bool) -> Void) {
        guard let panel = panels.first else { return answer(true) }
        panel.askToLeave { leave in
            if leave { ask(panels.dropFirst(), then: answer) } else { answer(false) }
        }
    }

    // MARK: handing the rest on

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || original.responds(to: selector)
    }

    override func forwardingTarget(for selector: Selector!) -> Any? { original }
}

extension CloseGuard: NSWindowDelegate {
    /// Always no: the page answers a moment later, and the window is closed then.
    func windowShouldClose(_ window: NSWindow) -> Bool {
        panel.askToLeave { [self] leave in
            // Not this window's delegate any more: an earlier ⌘W that waited for the same answer has
            // closed it.
            guard leave, window.delegate === self,
                  original.windowShouldClose?(window) ?? true else { return }
            window.close()
        }
        return false
    }

    /// Steps aside first, so that SwiftUI takes the window down as if nothing had stood here.
    func windowWillClose(_ notification: Notification) {
        guard let window = notification.object as? NSWindow else { return }
        window.delegate = original
        original.windowWillClose?(notification)
        Self.posted[ObjectIdentifier(window)] = nil
    }
}
