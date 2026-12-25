import XCTest

/// Drives a page whose link opens a new tab. The app has no tabs, so it has to find another place.
///
/// It brings a panel of its own (`StubPanel`), so it needs no machine and nothing named.
final class NewTabTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// A link to an app of the page's own machine opens over the page. The name in it is one that
    /// only the machine resolves, so in the phone's browser it would lead nowhere.
    func testLinkToAnAppOpensOverThePage() throws {
        let panel = try StubPanel()
        defer { panel.stop() }
        let app = XCUIApplication()
        app.launchEnvironment["ADI_DEV_PANEL"] = "stub=http://127.0.0.1:\(panel.port)"
        // The app wakes a service through this before it opens it, and the default is the front door
        // of the Mac that the test runs on.
        app.launchEnvironment["ADI_DEV_FRONTDOOR"] = "127.0.0.1:\(panel.port)"
        app.launch()

        let shop = app.buttons.matching(NSPredicate(format: "identifier == 'app' AND label CONTAINS 'Shop'")).firstMatch
        XCTAssertTrue(shop.waitForExistence(timeout: 30), "the app was never listed")
        shop.tap()
        let link = app.webViews.links["Open the library"]
        XCTAssertTrue(link.waitForExistence(timeout: 30), "its page never opened")
        link.tap()
        let library = app.webViews.staticTexts["Nothing in the library"]
        XCTAssertTrue(library.waitForExistence(timeout: 30), "the link led nowhere")

        app.buttons["Done"].firstMatch.tap()
        let back = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isHittable == true"), object: link)
        XCTAssertEqual(XCTWaiter().wait(for: [back], timeout: 10), .completed, "the page under it is gone")
    }
}
