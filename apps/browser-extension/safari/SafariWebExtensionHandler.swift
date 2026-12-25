import Foundation
import SafariServices

/// Principal class for the ADI Capture Safari Web Extension (`.appex`).
/// WebExtension APIs (`tabs.captureVisibleTab`, `scripting`, `storage`, and direct fetches to
/// `https://app.adi` / `http://127.0.0.1:8000`) run inside Safari's Web Extension runtime; this
/// native handler answers optional health pings from the extension if requested.
final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: ["ok": true, "app": "ADI Capture"]]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}
