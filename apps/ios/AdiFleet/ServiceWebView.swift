import SwiftUI
import WebKit

/// One service on one node, in a web view.
///
/// The URL is `http://127.0.0.1:<port>` — a loopback listener inside this app that carries the
/// request to the node over the mesh. That is a real origin, which is the point: relative URLs,
/// cookies, `localStorage` and WebSocket upgrades all behave exactly as they do when the same
/// dashboard is opened on a Mac, because the fleet design already forbids a page from knowing its
/// own address.
struct ServiceView: View {
    let node: Node
    let service: String
    /// True when the node has not granted this label yet, so it is asked to before the port is
    /// bound. Doing it in this order matters: a listener bound to a service the node refuses would
    /// answer every request with the same refusal page, and reloading would never clear it.
    var share = false
    /// Where on the service to land. A path and query, never an address: the origin is whatever
    /// port the mesh bound.
    var path = "/"
    let model: FleetModel

    @State private var port: UInt16?
    /// Set instead of `port` for the debug panel, whose services are not behind the mesh.
    @State private var direct: URL?
    @State private var failure: String?
    @State private var asking = false
    @State private var challenge = AuthChallenge()
    /// The page of this service that was last asked for in a new tab.
    @State private var tab: Tab?
    /// Counts the tries at opening this service. Changing it is what runs the opening again.
    @State private var attempt = 0
    /// True once the node has agreed to share the service, so a second try does not ask again —
    /// and does not wait out the node's grant window a second time.
    @State private var granted = false

    private struct Tab: Identifiable {
        let path: String
        var id: String { path }
    }

    var body: some View {
        Group {
            if failure == nil, let url = direct ?? port.flatMap({ URL(string: "http://127.0.0.1:\($0)\(path)") ?? URL(string: "http://127.0.0.1:\($0)/") }) {
                WebView(
                    url: url,
                    node: node.petname,
                    challenge: challenge,
                    opened: { tab = Tab(path: $0) },
                    // A page that never arrived is a dark, empty screen with nothing to say why —
                    // which reads as the app being broken rather than the service being down.
                    failed: { failure = $0 }
                )
            } else if let failure {
                VStack(spacing: 12) {
                    LucideIcon(icon: .triangleAlert, size: .xl)
                        .foregroundStyle(ADI.ink3)
                    Text("Cannot open \(service)")
                        .font(ADI.TextStyle.section)
                        .foregroundStyle(ADI.ink)
                    Text(failure)
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink2)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 320)
                    // The way back from a failure that has passed. Without it the only one was
                    // leaving the screen and tapping the same row again.
                    Button("Try again") { retry() }
                        .buttonStyle(.adi(.normal))
                        .padding(.top, 8)
                        .accessibilityIdentifier("retry")
                }
                .padding(32)
            } else {
                VStack(spacing: 12) {
                    ProgressView().controlSize(.large)
                    if asking {
                        Text("Asking \(node.petname) to share \(service)…")
                            .font(ADI.TextStyle.small)
                            .foregroundStyle(ADI.ink3)
                    }
                }
            }
        }
        // The page surface behind every state, and behind the safe areas the page is allowed to
        // run under. Without it the screen is dark only where the page has painted, and the strip
        // under the home indicator stays the system background — which reads as a rendering bug.
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ADI.bg)
        .ignoresSafeArea(edges: .bottom)
        // A page gets the whole screen under the bar; the tabs come back with the list.
        .toolbar(.hidden, for: .tabBar)
        .colorScheme(.dark)
        .navigationTitle("\(service) · \(node.petname)")
        .navigationBarTitleDisplayMode(.inline)
        // The bar stays, page or no page. It used to be hidden once the port was bound, to spend
        // the ~44pt on the dashboard instead — a dashboard is one origin with its own header
        //, so the second bar restated the row that had just been tapped.
        //
        // That trade was wrong, and it was wrong in the direction that matters. What it bought was
        // a strip of pixels; what it cost was the way out: an opened dashboard became a full-screen
        // page of somebody else's making with no back button and no title, leaving only the edge
        // swipe — a gesture a person has to already know, that a page handling its own horizontal
        // drags can swallow, and that nothing on screen suggests. Whatever is behind that bar, the
        // app has to remain obviously escapable from it.

        // The mesh has just looked for a connection again — the phone changed network, or came
        // back from a long while away. Whatever failed before that failed on the old one.
        .onChange(of: model.reconnects) {
            if failure != nil { retry() }
        }
        .task(id: attempt) {
            #if DEBUG
            if let panel = DevPanel.current, panel.node.petname == node.petname {
                await panel.wake(service)
                direct = panel.address(of: service, path: path)
                if direct == nil { failure = "\(service) has no port on the debug panel." }
                return
            }
            #endif
            if share, !granted {
                asking = true
                let refusal = await model.share(service, on: node)
                if let refusal {
                    asking = false
                    failure = refusal
                    return
                }
                // The grant is written, and the node still refuses for a moment.
                //
                // Its gateway serves from an in-memory snapshot of the registry and re-reads it
                // every five seconds (`adi-mesh/src/gateway.rs`, `RELOAD_INTERVAL`), so a request
                // sent the instant the grant lands is judged against a registry that has never
                // heard of it. The fleet design says this in as many words: *a client must wait
                // out that window before it reports a pairing as done, or the operator pairs
                // successfully and is then told they are not authorized.*
                //
                // Without this wait the page loads, the node answers "this machine holds no grant
                // for that service", and that error is what stays on screen — the web view has no
                // reason to retry and the app cannot see the refusal, because it happens inside
                // the tunnel after `open` has already succeeded. It was a race the phone usually
                // won and the iPad usually lost, which is the worst kind: it looks like a flake.
                try? await Task.sleep(for: .seconds(6))
                asking = false
                granted = true
            }
            do {
                port = try await Mesh.shared.open(node: node.petname, service: service)
            } catch {
                failure = error.localizedDescription
            }
        }
        .alert("Sign in to \(node.petname)", isPresented: $challenge.asking) {
            TextField("Username", text: $challenge.username)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            SecureField("Password", text: $challenge.password)
            Button("Sign in") { challenge.submit(saveFor: node.petname) }
            Button("Cancel", role: .cancel) { challenge.cancel() }
        } message: {
            Text("This node asks for a password. It was shown once on the node when it paired.")
        }
        // Over the page that asked, not in its place: that one keeps its position and whatever has
        // been typed into it, and closing this one is the way back to it.
        .sheet(item: $tab) { tab in
            NavigationStack {
                ServiceView(node: node, service: service, path: tab.path, model: model)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { self.tab = nil }
                        }
                    }
            }
        }
    }

    /// Open the service again from the top: the port is asked for again, and the page — a new
    /// web view, since the old one is gone with the failure screen — is loaded again.
    private func retry() {
        failure = nil
        attempt += 1
    }
}

/// The node's Basic-auth gate, answered from the Keychain and — only when that fails — from a
/// prompt.
///
/// A gate that a viewer could skip would not be a gate (§5), so this never guesses: an empty
/// Keychain or a rejected credential means asking, and a cancel means the request fails rather than
/// retrying without one.
@MainActor
@Observable
final class AuthChallenge {
    var asking = false
    var username = ""
    var password = ""

    /// Held while the alert is up; the web view's request is suspended until it is called.
    private var pending: ((URLCredential?) -> Void)?

    /// Answer a challenge: stored credential first, prompt second.
    ///
    /// `previousFailures` is what distinguishes "we have never been asked" from "what we sent was
    /// refused" — without it, a rotated password would loop forever, re-sending the stale one.
    func answer(node: String, previousFailures: Int, completion: @escaping (URLCredential?) -> Void) {
        if previousFailures == 0, let stored = Keychain.credential(for: node) {
            completion(URLCredential(user: stored.username, password: stored.password, persistence: .forSession))
            return
        }
        username = Keychain.credential(for: node)?.username ?? "adi"
        password = ""
        pending = completion
        asking = true
    }

    /// Send what was typed, and remember it — a password typed once should not be typed twice.
    func submit(saveFor node: String) {
        Keychain.save(.init(username: username, password: password), for: node)
        pending?(URLCredential(user: username, password: password, persistence: .forSession))
        pending = nil
    }

    func cancel() {
        pending?(nil)
        pending = nil
    }
}

/// The `WKWebView` itself.
private struct WebView: UIViewRepresentable {
    let url: URL
    /// Which node this is, for the Keychain. Passed down rather than derived from `url`, because
    /// the URL is a loopback port and says nothing about whose service is behind it.
    let node: String
    let challenge: AuthChallenge
    /// Called with the path when the page asks for another one of its service in a new tab.
    let opened: (String) -> Void
    /// Called with the reason when the page itself could not be loaded.
    let failed: (String) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(page: url, node: node, challenge: challenge, opened: opened, failed: failed)
    }

    func makeUIView(context: Context) -> WKWebView {
        // The default, persistent data store: the port a service is served on is stable across
        // launches precisely so the page's own state survives with it (see `viewer::ports`), and a
        // non-persistent store would throw that away on every launch.
        let view = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        // The page surface under the page, in three places because a white flash can come from any
        // of them: the view itself before the first paint, the scroll view when a page is
        // rubber-banded past its own end, and the default opaque white a WKWebView starts with. A
        // dashboard paints `--bg` itself; the one frame before it does is what is being removed.
        let ground = UIColor(ADI.bg)
        view.isOpaque = false
        view.backgroundColor = ground
        view.scrollView.backgroundColor = ground
        // Off, and that is what makes hiding the navigation bar safe. Both this and the stack's
        // interactive pop want the same left-edge swipe, and with no bar on screen the pop is the
        // only way out — so the two cannot both have it. In-page history is the smaller loss: a
        // dashboard is a single-origin app with its own controls, while being unable to leave it is
        // a dead end.
        view.allowsBackForwardNavigationGestures = false
        view.load(URLRequest(url: url))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    /// A dialog is not part of this view, so it would stay up after the page that asked is gone.
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.dialog?.dismiss(animated: false)
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        private let page: URL
        private let node: String
        private let challenge: AuthChallenge
        private let opened: (String) -> Void
        private let failed: (String) -> Void
        /// What the page is asking the person right now.
        fileprivate weak var dialog: UIAlertController?

        init(
            page: URL, node: String, challenge: AuthChallenge,
            opened: @escaping (String) -> Void, failed: @escaping (String) -> Void
        ) {
            self.page = page
            self.node = node
            self.challenge = challenge
            self.opened = opened
            self.failed = failed
        }

        /// The first load failing: nothing answered on the port, or the connection dropped before
        /// a page came back. A failure *inside* a loaded page is the page's own business.
        func webView(
            _ webView: WKWebView,
            didFailProvisionalNavigation navigation: WKNavigation!,
            withError error: Error
        ) {
            // Cancelled is what a redirect or a second load looks like, not a failure.
            guard (error as NSError).code != NSURLErrorCancelled else { return }
            failed(error.localizedDescription)
        }

        func webView(
            _ webView: WKWebView,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodHTTPBasic else {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            // Keyed by petname, not by the realm the node sends: the realm is the node's own
            // nickname, and §2 is explicit that what this device calls a node is its own business.
            let node = self.node
            let failures = challenge.previousFailureCount
            Task { @MainActor in
                self.challenge.answer(node: node, previousFailures: failures) { credential in
                    if let credential {
                        completionHandler(.useCredential, credential)
                    } else {
                        completionHandler(.cancelAuthenticationChallenge, nil)
                    }
                }
            }
        }

        // Without the four below WebKit answers for the person and tells nobody: `confirm` is false,
        // `prompt` is null, `alert` shows nothing, and `window.open` and `target="_blank"` open
        // nothing. The panel asks before it stops or restarts services, so those buttons would be
        // dead.

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            switch NewTab(navigationAction.request.url, askedBy: page) {
            case .own(let path): opened(path)
            case .away(let address): UIApplication.shared.open(address)
            case nil: break
            }
            return nil
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping () -> Void
        ) {
            ask(message, for: webView, cancel: false) { _ in completionHandler() }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (Bool) -> Void
        ) {
            ask(message, for: webView) { completionHandler($0 != nil) }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (String?) -> Void
        ) {
            ask(prompt, for: webView, suggesting: defaultText ?? "", answer: completionHandler)
        }

        /// Put a page's question to the person. The answer is what they typed, an empty text where
        /// there was nothing to type, or `nil` when they cancelled.
        ///
        /// A page that is not on the screen has nobody to ask. Its question counts as cancelled.
        private func ask(
            _ question: String, for view: WKWebView, suggesting text: String? = nil, cancel: Bool = true,
            answer: @escaping (String?) -> Void
        ) {
            let answer = Answer(answer)
            let dialog = UIAlertController(title: nil, message: question, preferredStyle: .alert)
            if let text { dialog.addTextField { $0.text = text } }
            if cancel { dialog.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in answer.give(nil) }) }
            dialog.addAction(UIAlertAction(title: "OK", style: .default) { [weak dialog] _ in
                answer.give(dialog?.textFields?.first?.text ?? "")
            })
            // Only the topmost view controller can present.
            var top = view.window?.rootViewController
            while let next = top?.presentedViewController { top = next }
            top?.present(dialog, animated: true)
            self.dialog = dialog
        }
    }
}

/// An answer that a page is waiting for, given exactly once. WebKit raises an exception when one is
/// dropped, so a dialog that goes away without either button counts as cancelled.
private final class Answer {
    private var waiting: ((String?) -> Void)?

    init(_ waiting: @escaping (String?) -> Void) { self.waiting = waiting }

    deinit { waiting?(nil) }

    func give(_ text: String?) {
        waiting?(text)
        waiting = nil
    }
}
