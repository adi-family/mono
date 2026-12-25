import AppKit
import Security
import SwiftUI
import WebKit

/// The page behind `PanelWindow`: a `WKWebView` locked to the control panel (`app.<domain>`),
/// opening anything else in the default browser, and implementing the native JS dialogs and file
/// picker WebKit delegates to its embedder.
///
/// This is a viewer, not a browser and not a second control panel. Every button in it is a browser
/// control, and the thing it displays is the panel `adi-app` already serves; the house rule that
/// control logic lives in `adi-core` is not bent by it, because nothing here decides anything
/// about the install.
///
/// Deliberately *not* `@MainActor`. WebKit's delegate protocols are not actor-isolated, and a
/// main-actor class satisfying them warns today and is rejected under Swift 6. Everything here is
/// main-thread work regardless: WebKit calls its delegates there, and the views are on the main
/// actor already.
final class WebPanel: NSObject, ObservableObject, Identifiable {
    let id = UUID()

    /// The control panel's home URL (`https://app.<domain>/`).
    let home: URL

    /// The page's own title, for the window to wear. Empty until the page says.
    @Published private(set) var title = ""
    @Published private(set) var canGoBack = false
    @Published private(set) var canGoForward = false
    @Published private(set) var loading = false
    /// Why the last navigation failed, until the next one starts.
    @Published private(set) var failure: String?

    let webView: WKWebView

    /// Called when the page asks for a new tab/window (`target="_blank"` / `window.open`) pointing
    /// at an `app.<domain>` URL, so the macOS app opens a dedicated ADI window instead of replacing
    /// the current page.
    var onOpenWindow: ((URL) -> Void)?

    /// Script message handler name registered on `WKUserContentController` for element capture.
    private static let captureHandlerName = "adiCapture"

    /// Held for as long as the panel is: dropping these stops the observations.
    private var observations: [NSKeyValueObservation] = []

    init(home: URL) {
        self.home = home

        let configuration = WKWebViewConfiguration()
        // The default, persistent data store. The panel keeps view state in `localStorage` and
        // the front door's hosts are stable across launches on purpose, so a window that forgot
        // where it was every time would be a demo of the panel rather than the panel.
        configuration.websiteDataStore = .default()
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()

        configuration.userContentController.add(
            WeakCaptureMessageHandler(self),
            name: Self.captureHandlerName
        )

        webView.navigationDelegate = self
        webView.uiDelegate = self
        // The two-finger swipe, which is the only back gesture anyone tries.
        webView.allowsBackForwardNavigationGestures = true
        // The page surface behind the page — the frame before the panel paints, and the rubber
        // band past its end. Without it both are the opaque white a `WKWebView` starts on, which
        // in a dark window reads as a flash of something broken.
        webView.underPageBackgroundColor = NSColor(ADI.bg)
        if #available(macOS 13.3, *) {
            // Right-click → Inspect Element. This is a window onto your own machine's panel, and
            // the person most likely to open it is the one changing that panel.
            webView.isInspectable = true
        }

        // The title is watched rather than sampled. A page sets `document.title` when it likes —
        // at parse time, or after its script has run — so reading it in the navigation callbacks
        // catches it only sometimes.
        observations = [
            webView.observe(\.title) { [weak self] view, _ in
                self?.title = view.title ?? ""
            },
        ]
    }

    deinit {
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: Self.captureHandlerName
        )
    }

    // MARK: element screenshot capture

    /// Start the interactive element selector inside the panel's web view. Injects the bundled
    /// `capture-overlay.js` if the current page has not already loaded it, then activates picking.
    func startElementCapture() {
        webView.evaluateJavaScript("Boolean(window.__adiAppCapture)") { [weak self] ready, _ in
            guard let self else { return }
            if ready as? Bool == true {
                self.webView.evaluateJavaScript("window.__adiAppCapture.start()", completionHandler: nil)
                return
            }
            guard let url = Bundle.main.url(forResource: "capture-overlay", withExtension: "js"),
                  let script = try? String(contentsOf: url, encoding: .utf8) else {
                return
            }
            self.webView.evaluateJavaScript(script + "\nwindow.__adiAppCapture?.start();", completionHandler: nil)
        }
    }

    fileprivate func handleCaptureMessage(_ body: Any) {
        guard let payload = body as? [String: Any],
              let action = payload["action"] as? String,
              let requestId = payload["requestId"] as? String else {
            return
        }

        switch action {
        case "capture":
            let x = (payload["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (payload["y"] as? NSNumber)?.doubleValue ?? 0
            let width = (payload["width"] as? NSNumber)?.doubleValue ?? 0
            let height = (payload["height"] as? NSNumber)?.doubleValue ?? 0
            captureSnapshot(requestId: requestId, rect: CGRect(x: x, y: y, width: width, height: height))

        case "copy":
            guard let dataUrl = payload["dataUrl"] as? String else {
                resolveNativeCapture(requestId: requestId, payload: nil, error: "Missing image data")
                return
            }
            copySnapshotToPasteboard(requestId: requestId, dataUrl: dataUrl)

        default:
            resolveNativeCapture(requestId: requestId, payload: nil, error: "Unknown capture action")
        }
    }

    private func captureSnapshot(requestId: String, rect: CGRect) {
        let clamped = rect.intersection(webView.bounds)
        guard clamped.width >= 2, clamped.height >= 2 else {
            resolveNativeCapture(requestId: requestId, payload: nil, error: "Selected region is outside the visible window")
            return
        }
        let config = WKSnapshotConfiguration()
        config.rect = clamped
        config.afterScreenUpdates = true
        webView.takeSnapshot(with: config) { [weak self] image, error in
            guard let self else { return }
            if let error {
                self.resolveNativeCapture(requestId: requestId, payload: nil, error: error.localizedDescription)
                return
            }
            guard let image,
                  let tiff = image.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else {
                self.resolveNativeCapture(requestId: requestId, payload: nil, error: "Could not encode screenshot as PNG")
                return
            }
            let dataUrl = "data:image/png;base64," + png.base64EncodedString()
            self.resolveNativeCapture(requestId: requestId, payload: dataUrl, error: nil)
        }
    }

    private func copySnapshotToPasteboard(requestId: String, dataUrl: String) {
        guard let comma = dataUrl.firstIndex(of: ",") else {
            resolveNativeCapture(requestId: requestId, payload: nil, error: "Invalid PNG data URL")
            return
        }
        let b64 = String(dataUrl[dataUrl.index(after: comma)...])
        guard let pngData = Data(base64Encoded: b64), !pngData.isEmpty else {
            resolveNativeCapture(requestId: requestId, payload: nil, error: "Could not decode screenshot PNG")
            return
        }
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        let wrotePng = pasteboard.setData(pngData, forType: .png)
        if !wrotePng, let image = NSImage(data: pngData) {
            pasteboard.writeObjects([image])
        }
        resolveNativeCapture(requestId: requestId, payload: "ok", error: nil)
    }

    private func resolveNativeCapture(requestId: String, payload: String?, error: String?) {
        let args: [Any] = [requestId, payload ?? NSNull(), error ?? NSNull()]
        guard let json = try? JSONSerialization.data(withJSONObject: args),
              let encoded = String(data: json, encoding: .utf8) else {
            return
        }
        webView.evaluateJavaScript("window.__adiNativeCaptureCallback?.(...\(encoded));", completionHandler: nil)
    }

    // MARK: navigation controls

    /// Load the panel, once. Called when the window appears, which SwiftUI may do more than once
    /// per window — the guard is what keeps a redraw from throwing away where you had navigated
    /// to.
    func start() {
        guard webView.url == nil else { return }
        load(home)
    }

    func goBack() { webView.goBack() }
    func goForward() { webView.goForward() }
    func stop() { webView.stopLoading() }

    /// Reload — or load the panel, if the first attempt failed and there is nothing to reload.
    func reload() {
        if webView.url == nil { load(home) } else { webView.reload() }
    }

    /// ⇧⌘R: reload without the cache, the way a browser's hard reload does.
    func reloadFromOrigin() {
        if webView.url == nil { load(home) } else { webView.reloadFromOrigin() }
    }

    func load(_ url: URL) {
        failure = nil
        webView.load(URLRequest(url: url))
    }

    /// Hand the current page to the default browser — the escape hatch out of this window, for
    /// the extension, the profile or the devtools somebody would rather use.
    func openInDefaultBrowser() {
        NSWorkspace.shared.open(webView.url ?? home)
    }

    // MARK: leaving a page with unsaved edits

    /// Everyone waiting to hear whether the page may go. One question serves them all, so a second
    /// ⌘W while the first is being asked does not put up a second sheet.
    private var leaving: [(Bool) -> Void] = []

    /// Whether the page may go, because its window closes, it is reloaded or the app quits: yes at
    /// once when it holds nothing unsaved, and otherwise whatever the person says.
    ///
    /// A browser asks this itself. A `WKWebView` does so only through a private method of its
    /// delegate, and without that it drops the page, and the edits in it, without a word.
    func askToLeave(then answer: @escaping (Bool) -> Void) {
        leaving.append(answer)
        guard leaving.count == 1 else { return }
        holdsEdits { [self] edits in
            guard edits, let window = webView.window else { return settleLeaving(true) }
            // The page can be in a tab behind another one, and the app behind another app (*Quit* in
            // the Dock's menu): the question has to come up where it is seen.
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
            let alert = sheet("Leave without saving?")
            alert.informativeText = "Your changes on this page will be lost."
            // No key says Leave: an alert gives its first button Return, and one meant for the page
            // but typed a moment too late would throw the page away.
            let leave = alert.addButton(withTitle: "Leave")
            leave.keyEquivalent = ""
            leave.hasDestructiveAction = true
            alert.addButton(withTitle: "Stay").keyEquivalent = "\u{1b}"
            present(alert) { [self] response in
                // Still attached at this point, and the answer may close the window under it.
                alert.window.orderOut(nil)
                settleLeaving(response == .alertFirstButtonReturn)
            }
        }
    }

    private func settleLeaving(_ leave: Bool) {
        let waiting = leaving
        leaving = []
        waiting.forEach { $0(leave) }
    }

    /// Whether the page would object to being unloaded, asked the way a browser asks: a page with
    /// unsaved edits has a `beforeunload` handler that cancels the event.
    ///
    /// A page that has not answered within a second counts as one with nothing to lose. It hangs or
    /// has crashed, and must not keep its window from closing.
    private func holdsEdits(_ answer: @escaping (Bool) -> Void) {
        let first = FirstAnswer(for: answer)
        // A timer, not the main queue: `InstallLocation.relaunch` quits from inside a block of that
        // queue, which then runs nothing else until the quit has its answer.
        let limit = Timer(timeInterval: 1, repeats: false) { _ in first.give(false) }
        RunLoop.main.add(limit, forMode: .common)
        webView.evaluateJavaScript("""
            (() => {
              const event = new Event("beforeunload", { cancelable: true });
              window.dispatchEvent(event);
              return event.defaultPrevented;
            })()
            """) { result, _ in
            limit.invalidate()
            first.give(result as? Bool ?? false)
        }
    }

    /// Passes on the first answer and lets go of whoever waited for it. WebKit keeps the block that
    /// takes the page's answer for as long as the page hangs, and that block must not keep the page:
    /// it would hang on for good behind a window that has closed.
    private final class FirstAnswer {
        private var waiting: ((Bool) -> Void)?

        init(for waiting: @escaping (Bool) -> Void) { self.waiting = waiting }

        func give(_ answer: Bool) {
            let waiting = self.waiting
            self.waiting = nil
            waiting?(answer)
        }
    }

    // MARK: zoom

    /// How far this page is blown up. Not remembered across launches: a page zoomed in to read
    /// one number is not a preference, and a window that came back at 175% with no visible reason
    /// why would be a bug report.
    @Published private(set) var zoom: Double = 1

    /// The stops ⌘+ and ⌘− walk, which are a browser's. A multiplier per press would take the same
    /// number of presses to get somewhere useful and land on values nobody chose.
    private static let zoomStops: [Double] = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]

    func zoomIn() { setZoom(Self.zoomStops.first { $0 > zoom + 0.001 } ?? Self.zoomStops[Self.zoomStops.count - 1]) }
    func zoomOut() { setZoom(Self.zoomStops.last { $0 < zoom - 0.001 } ?? Self.zoomStops[0]) }
    func resetZoom() { setZoom(1) }

    /// Whether ⌘0 has anything to undo — so *Actual Size* greys out on a page that is already at it.
    var zoomed: Bool { abs(zoom - 1) > 0.001 }

    private func setZoom(_ value: Double) {
        zoom = value
        webView.pageZoom = value
    }

    // MARK: find in page

    @Published private(set) var finding = false
    @Published var query = ""

    /// Whether the last search hit anything — nil before there has been one. There is deliberately
    /// no "3 of 17": `WKFindResult` reports `matchFound` and nothing else, and a count computed
    /// separately in JavaScript would disagree with WebKit's own highlighting often enough
    /// (shadow DOM, `visibility: hidden`, text split across nodes) to be worse than no count.
    @Published private(set) var found: Bool?

    /// Bumped by every ⌘F, so the bar takes the keyboard again when it is already open — which is
    /// what pressing ⌘F a second time is *for*.
    @Published private(set) var findFocus = 0

    func startFind() {
        finding = true
        findFocus += 1
    }

    /// Close the bar and take WebKit's highlight off the page with it. Leaving the match selected
    /// behind a closed bar is a page that looks like something is still selected for no reason.
    func endFind() {
        finding = false
        found = nil
        webView.evaluateJavaScript("window.getSelection().removeAllRanges()", completionHandler: nil)
    }

    /// Search, from wherever the last match left off. Wrapping, because a find that stops at the
    /// bottom of the document makes you scroll up to search the top again.
    ///
    /// Not trimmed: a search for a word with a space either side of it is a real search, and one
    /// for `  ` is the user's business.
    func find(backwards: Bool = false) {
        guard !query.isEmpty else {
            found = nil
            return
        }
        let configuration = WKFindConfiguration()
        configuration.backwards = backwards
        configuration.caseSensitive = false
        configuration.wraps = true
        webView.find(query, configuration: configuration) { [weak self] result in
            self?.found = result.matchFound
        }
    }

    /// What this window says it is: the page's own title, else the host it is on until there is one.
    var label: String {
        if !title.isEmpty { return title }
        return webView.url?.host ?? home.host ?? "ADI"
    }

    /// Read the page's own state back into published properties.
    private func sync() {
        canGoBack = webView.canGoBack
        canGoForward = webView.canGoForward
        title = webView.title ?? ""
    }

    /// Whether a URL belongs to the control panel itself (`app.<domain>`).
    ///
    /// Only pages on the control panel's own host stay inside this window; every other page —
    /// dashboards, hive services, localhost ports, and external sites — opens in a new tab in the
    /// default browser.
    private func isAppHost(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased(), let homeHost = home.host?.lowercased() else {
            return false
        }
        return host == homeHost
    }

    private static func isWebURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https"
    }

    /// Whether a URL belongs to this install: its own zone (`app.adi`, `<project>.adi`, and the
    /// `….n.adi` names a node's services are fronted under) or a loopback port. Used to decide
    /// which TLS challenges trust the front door's own CA.
    static func isLocal(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return url.isFileURL }
        if host == Core.domain || host.hasSuffix(".\(Core.domain)") { return true }
        return ["localhost", "127.0.0.1", "::1"].contains(host)
    }
}

// MARK: - navigation

extension WebPanel: WKNavigationDelegate {
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        // ⌘-click always opens in a new tab in the default browser.
        let isLinkClick = navigationAction.navigationType == .linkActivated
        if isLinkClick, navigationAction.modifierFlags.contains(.command), Self.isWebURL(url) {
            if isAppHost(url), let open = onOpenWindow {
                open(url)
            } else {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
            return
        }

        // Anything that would navigate the main frame off `app.<domain>` — clicks, redirects,
        // `window.location` — opens in the default browser instead, keeping this window dedicated
        // to the control panel. Non-HTTP(S) internal URLs (`about:blank`, `blob:`, `data:`) stay
        // allowed.
        let mainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if mainFrame, Self.isWebURL(url), !isAppHost(url) {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }

        // A link clicked inside a subframe that leaves `app.<domain>` also opens in the browser.
        if !mainFrame, isLinkClick, Self.isWebURL(url), !isAppHost(url) {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }

        // Asked here rather than in `reload()`, because the page's own menu and its scripts reload
        // it too.
        if mainFrame, navigationAction.navigationType == .reload {
            askToLeave { decisionHandler($0 ? .allow : .cancel) }
            return
        }

        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        loading = true
        failure = nil
        sync()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        sync()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loading = false
        sync()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        report(error)
    }

    /// Trust the front door's own CA for this install's zone, and nothing else.
    ///
    /// The leaf on `https://app.adi` is signed by a CA `adi-hive` minted on this machine, which the
    /// system trusts only once somebody has run `security add-trusted-cert` by hand — until then
    /// WebKit's default answer is a TLS error and an empty window. So a challenge from a local
    /// host is evaluated with that CA added as an anchor *on top of* the system's: a certificate
    /// the system already trusts still passes, and one the CA did not sign still fails. Any other
    /// host gets WebKit's default handling untouched. The CA is name-constrained to `.adi`,
    /// `localhost` and `127/8` (crates/adi-hive/src/tls.rs), so anchoring it here cannot vouch
    /// for a name outside them either.
    func webView(_ webView: WKWebView,
                 didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = space.serverTrust,
              let host = URL(string: "https://\(space.host)"), Self.isLocal(host),
              let ca = Self.frontDoorCA() else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        SecTrustSetAnchorCertificates(trust, [ca] as CFArray)
        SecTrustSetAnchorCertificatesOnly(trust, false)
        if SecTrustEvaluateWithError(trust, nil) {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }

    /// Read on every challenge rather than cached: `adi-hive` replaces the CA when its parameters
    /// change (`CA_PARAMS_VERSION`), and a copy held from launch would refuse the new one.
    private static func frontDoorCA() -> SecCertificate? {
        guard let pem = try? String(contentsOf: Core.frontDoorCA, encoding: .utf8) else { return nil }
        let base64 = pem
            .components(separatedBy: .newlines)
            .filter { !$0.hasPrefix("-----") }
            .joined()
        guard let der = Data(base64Encoded: base64) else { return nil }
        return SecCertificateCreateWithData(nil, der as CFData)
    }

    func webView(_ webView: WKWebView,
                 didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        report(error)
    }

    private func report(_ error: Error) {
        loading = false
        sync()
        // `NSURLErrorCancelled` is "another navigation replaced this one" — a link pressed while
        // the previous page was still loading. Nothing went wrong, and putting an error sheet over
        // a page that is loading correctly would be the only thing that had.
        let failure = error as NSError
        guard !(failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled) else {
            return
        }
        self.failure = error.localizedDescription
    }
}

// MARK: - what a page asks of its window

extension WebPanel: WKUIDelegate {
    /// `target="_blank"` and `window.open`. Anything outside `app.<domain>` opens in a new tab in
    /// the default browser; an `app.<domain>` link opens a new ADI window via `onOpenWindow` (or
    /// loads in place if no window opener is attached).
    ///
    /// Returning nil tells WebKit not to expect a new web view back.
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if !isAppHost(url) {
                NSWorkspace.shared.open(url)
            } else if let open = onOpenWindow {
                open(url)
            } else if navigationAction.modifierFlags.contains(.command) {
                NSWorkspace.shared.open(url)
            } else {
                webView.load(navigationAction.request)
            }
        }
        return nil
    }

    // The three JavaScript panels, native. Not optional politeness: the panel guards every
    // destructive action with `confirm()` (`adi-webapp`'s `ui::confirm`), and WebKit's answer to a
    // `WKUIDelegate` that does not implement this is *false* — so "Delete" would silently do
    // nothing, over and over, with no error anywhere to explain it.

    func webView(_ webView: WKWebView,
                 runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        let alert = sheet(message)
        alert.addButton(withTitle: "OK")
        present(alert) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let alert = sheet(message)
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        present(alert) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let alert = sheet(prompt)
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 22))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        present(alert) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    /// The file picker, for the same reason the three above are here. A page cannot open one by
    /// itself — `<input type=file>` asks its embedder — and WebKit's answer to a `WKUIDelegate`
    /// that does not implement this is *nothing at all*: the composer's paperclip opens no window,
    /// logs no error, and looks like a dead button.
    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.canCreateDirectories = false
        // No `allowedContentTypes`: the composer sends no `accept` on purpose — a PDF, a CSV or a
        // log is as attachable as a screenshot — and a filter invented here would grey out the
        // file the operator opened this panel to send.
        if let window = webView.window {
            panel.beginSheetModal(for: window) { response in
                completionHandler(response == .OK ? panel.urls : nil)
            }
        } else {
            completionHandler(panel.runModal() == .OK ? panel.urls : nil)
        }
    }

    private func sheet(_ message: String) -> NSAlert {
        let alert = NSAlert()
        alert.messageText = message
        alert.alertStyle = .informational
        return alert
    }

    /// As a sheet on the window the page is in, so it is obvious *which* page is asking — and
    /// modal only to that window, so the rest of the app keeps working. Falls back to a modal run
    /// in the rare moment the view has no window yet.
    private func present(_ alert: NSAlert, then answer: @escaping (NSApplication.ModalResponse) -> Void) {
        if let window = webView.window {
            alert.beginSheetModal(for: window, completionHandler: answer)
        } else {
            answer(alert.runModal())
        }
    }
}

/// Breaks the strong reference `WKUserContentController` holds on its script message handlers so
/// closing a panel window releases its `WebPanel` cleanly.
private final class WeakCaptureMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var panel: WebPanel?

    init(_ panel: WebPanel) {
        self.panel = panel
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        panel?.handleCaptureMessage(message.body)
    }
}
