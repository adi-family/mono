import Foundation

/// Where an address goes that a page wants opened in a new tab or window. The app has neither.
enum NewTab: Equatable {
    /// On the page's own service, at this path and query. The origin is a loopback port of this
    /// app's, so the phone's browser would find nothing there.
    case own(path: String)
    /// To the phone, for its browser or its mail.
    case away(URL)

    /// `nil` when nothing is to be opened:
    ///
    /// - `about:blank` is asked for by a page that does not know the address yet and wants a window
    ///   to put it in later. It is told that it got none, and asks again with the address.
    /// - A scheme other than the web's or mail's would start whichever app claims it, and the address
    ///   can be one that a tool server or a message named.
    init?(_ address: URL?, askedBy page: URL) {
        guard let address, let root = URL(string: "/", relativeTo: page)?.absoluteString else { return nil }
        if address.absoluteString.hasPrefix(root) {
            self = .own(path: "/" + address.absoluteString.dropFirst(root.count))
        } else if ["http", "https", "mailto"].contains(address.scheme?.lowercased()) {
            self = .away(address)
        } else {
            return nil
        }
    }
}
