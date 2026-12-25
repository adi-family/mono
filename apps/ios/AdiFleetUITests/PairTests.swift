import XCTest

/// Drives the pairing sheet with an invite that is no good.
///
/// It takes a phone that is paired with nothing, because that is when the apps screen offers to pair,
/// and a network with a way to a relay, because the offer waits for one. No machine is involved: this
/// invite is refused before anything is dialled.
final class PairTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    func testRefusedInviteSaysWhyOnTheSheet() throws {
        let app = XCUIApplication()
        app.launch()

        let offer = app.buttons["Pair a node"].firstMatch
        XCTAssertTrue(offer.waitForExistence(timeout: 30), "this phone is paired already")
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: offer)
        XCTAssertEqual(XCTWaiter().wait(for: [ready], timeout: 60), .completed, "the mesh never came up")
        offer.tap()

        // A simulator has no camera, so the field to paste into is open already.
        let field = app.textViews.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "the pairing sheet never opened")
        field.tap()
        field.typeText("adi-invite:00")
        let pair = app.buttons["Pair"].firstMatch
        pair.tap()

        let problem = app.staticTexts["pair-problem"]
        XCTAssertTrue(problem.waitForExistence(timeout: 70), "the sheet never said why")
        let reason = problem.label
        XCTAssertTrue(pair.isEnabled, "another invite cannot be tried")

        // This tab has an alert for whatever the model keeps as its failure. The reason is the
        // sheet's own and must not be among that.
        app.buttons["Done"].firstMatch.tap()
        app.tabBars.buttons["Fleet"].tap()
        XCTAssertTrue(app.navigationBars["Fleet"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.alerts.firstMatch.waitForExistence(timeout: 3), "the reason came up again on another screen")

        // The log has it too, for whoever closed the sheet before the answer came.
        app.buttons["Event log"].firstMatch.tap()
        let entry = app.staticTexts.matching(NSPredicate(format: "label == %@", reason)).firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 10), "the event log does not say why")
    }
}
