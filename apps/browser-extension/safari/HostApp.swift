import AppKit
import SafariServices

/// Minimal macOS container app that hosts `Contents/PlugIns/ADI Capture.appex` so Safari discovers
/// the ADI Capture Web Extension without rebuilding the full universal `ADI.app` bundle.
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let extensionIdentifier: String = {
        let base = Bundle.main.bundleIdentifier ?? "family.adi.capture"
        return "\(base).safari-capture"
    }()

    private var window: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 420, height: 196),
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = "ADI Capture for Safari"
        window.isReleasedWhenClosed = false
        window.center()

        let content = NSView(frame: window.contentView?.bounds ?? .zero)
        content.wantsLayer = true
        content.layer?.backgroundColor = NSColor(srgbRed: 0.086, green: 0.086, blue: 0.086, alpha: 1).cgColor

        let title = NSTextField(labelWithString: "ADI Capture for Safari")
        title.font = .systemFont(ofSize: 16, weight: .semibold)
        title.textColor = NSColor(srgbRed: 0.925, green: 0.918, blue: 0.902, alpha: 1)
        title.frame = NSRect(x: 24, y: 136, width: 372, height: 24)

        let subtitle = NSTextField(wrappingLabelWithString: "Enable \"ADI Capture\" in Safari → Settings → Extensions to select any page element, screenshot it, and copy or send straight to ADI chat.")
        subtitle.font = .systemFont(ofSize: 13)
        subtitle.textColor = NSColor(srgbRed: 0.663, green: 0.651, blue: 0.627, alpha: 1)
        subtitle.frame = NSRect(x: 24, y: 74, width: 372, height: 52)

        let openBtn = NSButton(title: "Open Safari Extensions Settings…", target: self, action: #selector(openSafariSettings))
        openBtn.bezelStyle = .rounded
        openBtn.keyEquivalent = "\r"
        openBtn.frame = NSRect(x: 24, y: 24, width: 250, height: 32)

        content.addSubview(title)
        content.addSubview(subtitle)
        content.addSubview(openBtn)
        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        self.window = window
    }

    @objc private func openSafariSettings() {
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionIdentifier) { _ in }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
