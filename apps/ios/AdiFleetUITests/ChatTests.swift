import Network
import XCTest

/// Drives the chat screens against a control panel reached directly (`ADI_DEV_PANEL`), so they can
/// be exercised without spending a pairing.
///
/// ```sh
/// TEST_RUNNER_ADI_DEV_PANEL=mac=http://127.0.0.1:8000 \
/// TEST_RUNNER_ADI_SHOT_DIR=/tmp/adi-chat-shots \
///   xcodebuild test -project AdiFleet.xcodeproj -scheme AdiFleetShots \
///     -destination id=<simulator> -only-testing:AdiFleetUITests/ChatTests
/// ```
///
/// `testChats` is skipped unless a panel is named: there is nothing to chat with otherwise. It reads
/// the panel's real chats and writes nothing unless `ADI_CHAT_AGENT` names an agent to send one
/// message to. `testUnsentMessageComesBack` needs nothing named: it brings a panel of its own.
final class ChatTests: XCTestCase {
    private var environment: [String: String] { ProcessInfo.processInfo.environment }

    override func setUp() {
        continueAfterFailure = false
    }

    func testChats() throws {
        guard let panel = environment["ADI_DEV_PANEL"] else {
            throw XCTSkip("set TEST_RUNNER_ADI_DEV_PANEL=<name>=<url> to run the chat screens")
        }
        let app = XCUIApplication()
        app.launchEnvironment["ADI_DEV_PANEL"] = panel
        app.launch()

        // The app opens on its apps; one of them is all this asks of that screen.
        XCTAssertTrue(app.navigationBars["Apps"].waitForExistence(timeout: 30))
        // A named app if one was asked for (`ADI_APP_NAME`), else the first.
        let tiles = app.buttons.matching(identifier: "app")
        XCTAssertTrue(tiles.firstMatch.waitForExistence(timeout: 90), "the panel never listed an app")
        let tile = environment["ADI_APP_NAME"].map {
            tiles.matching(NSPredicate(format: "label CONTAINS %@", $0)).firstMatch
        } ?? tiles.firstMatch
        capture(app, "apps-01-grid")
        tile.tap()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 60), "the app never opened")
        Thread.sleep(forTimeInterval: 5)
        capture(app, "apps-02-open")
        app.navigationBars.buttons.firstMatch.tap()

        app.buttons["Chats"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Chats"].waitForExistence(timeout: 30))
        // Every session, so the chat this run looks for is listed whoever started it.
        app.buttons["filter"].firstMatch.tap()
        capture(app, "chat-00-filter")
        app.buttons["All sessions"].firstMatch.tap()
        // By identifier: a notice about a machine that did not answer is a row in the same list.
        let chats = app.descendants(matching: .any).matching(identifier: "chat")
        let first = chats.firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 90), "the panel never listed a chat")
        capture(app, "chat-01-list")

        // A named chat if one was asked for, else whichever is on top.
        if let wanted = environment["ADI_CHAT_TITLE"] {
            let field = app.searchFields.firstMatch
            if !field.exists { app.swipeDown() }
            XCTAssertTrue(field.waitForExistence(timeout: 10))
            field.tap()
            field.typeText(wanted)
            XCTAssertTrue(chats.firstMatch.waitForExistence(timeout: 20))
        }
        chats.firstMatch.tap()
        XCTAssertTrue(composer(app).waitForExistence(timeout: 30), "the chat never opened")
        Thread.sleep(forTimeInterval: 4)
        capture(app, "chat-02-thread")

        // Open the first folded group of tool calls, if the chat has one in view.
        let groups = app.buttons.matching(identifier: "calls")
        let calls = groups.element(boundBy: max(groups.count - 1, 0))
        if groups.count > 0, calls.isHittable {
            calls.tap()
            Thread.sleep(forTimeInterval: 3)
            capture(app, "chat-03-calls")
        }
        app.swipeDown()
        Thread.sleep(forTimeInterval: 1)
        capture(app, "chat-04-scrolled")

        // `ADI_CHAT_AGENT` picks an agent in the new-chat sheet; a message is sent to it only when
        // `ADI_CHAT_SEND` is set too, because that starts a real run on a real machine.
        guard let agent = environment["ADI_CHAT_AGENT"] else { return }
        // From a fresh launch: an active search replaces the bar the button lives in.
        app.terminate()
        app.launch()
        // From the apps screen, which is where the panel's home offers it too.
        XCTAssertTrue(app.buttons["New chat"].firstMatch.waitForExistence(timeout: 60))
        app.buttons["New chat"].firstMatch.tap()
        // The picker opens on the starred agents; the one asked for may not be one of them.
        let all = app.buttons["all-agents"].firstMatch
        XCTAssertTrue(app.buttons.matching(identifier: "agent").firstMatch.waitForExistence(timeout: 60),
                      "the panel never listed its agents")
        capture(app, "chat-05-agents")
        // Under the starred ones, so usually below the fold.
        let sheet = app.collectionViews.element(boundBy: app.collectionViews.count - 1)
        for _ in 0..<8 where !all.exists { sheet.swipeUp() }
        XCTAssertTrue(all.exists, "the picker has no way to every agent")
        all.tap()
        let row = app.buttons.matching(identifier: "agent")
            .matching(NSPredicate(format: "label CONTAINS %@", agent)).firstMatch
        for _ in 0..<20 where !row.exists { sheet.swipeUp() }
        XCTAssertTrue(row.exists, "no agent called \(agent)")
        row.tap()

        let composer = composer(app)
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        guard environment["ADI_CHAT_SEND"] != nil else { return }
        composer.tap()
        composer.typeText(environment["ADI_CHAT_MESSAGE"] ?? "Reply with exactly one word: pong")
        capture(app, "chat-06-draft")
        app.buttons["Send"].tap()
        Thread.sleep(forTimeInterval: 3)
        capture(app, "chat-07-sent")
        let answered = app.staticTexts.containing(NSPredicate(format: "label CONTAINS[c] 'pong'"))
        // Two of them: the question, and the answer.
        let deadline = Date().addingTimeInterval(180)
        while answered.count < 2, Date() < deadline { Thread.sleep(forTimeInterval: 2) }
        capture(app, "chat-08-answered")
        XCTAssertGreaterThanOrEqual(answered.count, 2, "the agent never answered")
    }

    /// A message that could not be delivered goes back into the composer, above what has been typed
    /// since, and why it was not delivered stays on screen while the chat goes on being read.
    func testUnsentMessageComesBack() throws {
        let panel = try StubPanel()
        defer { panel.stop() }
        let app = XCUIApplication()
        app.launchEnvironment["ADI_DEV_PANEL"] = "stub=http://127.0.0.1:\(panel.port)"
        app.launch()

        let tab = app.buttons["Chats"].firstMatch
        XCTAssertTrue(tab.waitForExistence(timeout: 30))
        tab.tap()
        let chat = app.descendants(matching: .any).matching(identifier: "chat").firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 30), "the chat was never listed")
        chat.tap()

        let composer = composer(app)
        XCTAssertTrue(composer.waitForExistence(timeout: 30), "the chat never opened")
        composer.tap()
        composer.typeText("first")
        app.buttons["Send"].tap()
        waitUntil("the message reached the panel") { panel.holding }
        composer.typeText("second")
        panel.refuse()

        let reason = app.staticTexts[StubPanel.refusal]
        XCTAssertTrue(reason.waitForExistence(timeout: 15), "nothing said that the message was not sent")
        // Without the case: the keyboard may capitalise what is typed into an empty field.
        waitUntil("both messages were in the composer") {
            (composer.value as? String)?.lowercased() == "first\n\nsecond"
        }
        capture(app, "chat-unsent")

        // Two more: the app asks for the second only once it has taken in the first.
        let read = panel.reads
        waitUntil("the chat was read twice more") { panel.reads >= read + 2 }
        XCTAssertTrue(reason.exists, "a later read took the reason away")
    }

    /// Wait for something only the stub knows, which there is no element to wait for.
    private func waitUntil(_ what: String, _ met: @escaping () -> Bool) {
        let expected = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in met() }, object: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [expected], timeout: 30), .completed, "never happened: \(what)")
    }

    /// The message field. By identifier, because a field that grows with its text is a text view
    /// to XCUITest on some systems and a text field on others.
    private func composer(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "composer").firstMatch
    }

    /// Attach a capture to the result, and write it to `ADI_SHOT_DIR` when one is named.
    private func capture(_ app: XCUIApplication, _ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let directory = environment["ADI_SHOT_DIR"] {
            try? FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: directory).appendingPathComponent("\(name).png"))
        }
    }
}

/// A control panel with one chat and one app in it, served from this process. Every read of the chat
/// succeeds, and a message sent to it is left unanswered until the test refuses it. The app is on the
/// panel's own port, and its page links to a page of the panel by the panel's name.
final class StubPanel {
    /// What a refused message is answered with.
    static let refusal = "The stub would not take it."

    var port: UInt16 { listener.port?.rawValue ?? 0 }

    private let listener: NWListener
    /// The listener and its connections call back here, and nothing below is touched anywhere else.
    private let queue = DispatchQueue(label: "stub-panel")
    private var waiting: [NWConnection] = []
    private var answeredReads = 0

    init() throws {
        let parameters = NWParameters.tcp
        // The loopback only. On every interface it would be a server on the Mac's network, and the
        // Mac's firewall would ask somebody whether that is all right.
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] in self?.accept($0) }
        let settled = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready, .failed, .waiting: settled.signal()
            default: break
            }
        }
        listener.start(queue: queue)
        settled.wait()
        guard port != 0 else { throw URLError(.cannotConnectToHost) }
    }

    /// Whether a message has arrived and is waiting for its answer.
    var holding: Bool { queue.sync { !waiting.isEmpty } }

    /// How many times the chat has been read.
    var reads: Int { queue.sync { answeredReads } }

    /// Answer the message that is waiting the way a machine that cannot be reached is answered for.
    func refuse() {
        queue.sync {
            waiting.forEach { answer($0, 502, #"{"ok":false,"error":"\#(Self.refusal)"}"#) }
            waiting = []
        }
    }

    func stop() { listener.cancel() }

    private func accept(_ connection: NWConnection) {
        connection.start(queue: queue)
        read(connection, Data())
    }

    /// Collect a request until all of it is here. A POST's body often comes in a packet of its own,
    /// and a connection closed on one half read is reset, which the app would see instead of the answer.
    private func read(_ connection: NWConnection, _ earlier: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self] data, _, _, _ in
            guard let self, let data else { return connection.cancel() }
            let request = earlier + data
            if let path = Self.path(ofWhole: request) {
                respond(to: path, on: connection)
            } else {
                read(connection, request)
            }
        }
    }

    private static func path(ofWhole request: Data) -> String? {
        guard let end = request.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: request[..<end.lowerBound], as: UTF8.self)
        let length = head.components(separatedBy: "\r\n")
            .first { $0.lowercased().hasPrefix("content-length:") }
            .flatMap { Int($0.drop { $0 != ":" }.dropFirst().trimmingCharacters(in: .whitespaces)) }
        guard request.count - end.upperBound >= length ?? 0 else { return nil }
        return head.components(separatedBy: " ").dropFirst().first
    }

    private func respond(to path: String, on connection: NWConnection) {
        if path == "/api/agents/run/reply" {
            waiting.append(connection)
        } else if path == "/api/agents/run/peek" {
            answeredReads += 1
            answer(connection, 200, #"{"turns":[{"role":"assistant","text":"Hello","seq":0}],"total_turns":1}"#)
        } else if path.hasPrefix("/api/agents/runs/all") {
            answer(connection, 200, #"{"agents":[{"name":"stub-agent","runs":[{"run_id":"1","title":"Stub chat"}]}]}"#)
        } else if path == "/api/dashboards" {
            answer(connection, 200, #"{"dashboards":[{"id":"shop","name":"Shop","host":"shop.adi","frontend_port":\#(port)}]}"#)
        } else if path == "/" {
            answer(connection, 200, #"<a target="_blank" href="http://app.adi/library">Open the library</a>"#, "text/html")
        } else if path == "/library" {
            answer(connection, 200, "<p>Nothing in the library</p>", "text/html")
        } else {
            // Its agents, which no test here looks at.
            answer(connection, 200, "{}")
        }
    }

    private func answer(
        _ connection: NWConnection, _ status: Int, _ body: String, _ type: String = "application/json"
    ) {
        let head = "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Bad Gateway")\r\nContent-Type: \(type)\r\n"
            + "Content-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n"
        connection.send(
            content: Data((head + body).utf8), contentContext: .finalMessage, isComplete: true,
            completion: .contentProcessed { _ in connection.cancel() })
    }
}
