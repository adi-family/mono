import Foundation

/// Where an address goes that a page wants opened in a new tab or window. The app has neither.
enum NewTab: Equatable {
    /// A page that only this app can open: one of the asking page's own service, whose origin is a
    /// loopback port of this app's, or one of a service that the address names on a machine.
    case app(AppRoute)
    /// To the phone, for its browser or its mail.
    case away(URL)

    /// `page` is what asks, a page of `service` on `node`. `nil` when nothing is to be opened:
    ///
    /// - `about:blank` is asked for by a page that does not know the address yet and wants a window
    ///   to put it in later. It is told that it got none, and asks again with the address.
    /// - A scheme other than the web's or mail's would start whichever app claims it, and the address
    ///   can be one that a tool server or a message named.
    init?(_ address: URL?, askedBy page: URL, of service: String, on node: String, paired: [String]) {
        guard let address, let root = URL(string: "/", relativeTo: page)?.absoluteString else { return nil }
        if address.absoluteString.hasPrefix(root) {
            let path = "/" + address.absoluteString.dropFirst(root.count)
            self = .app(AppRoute(node: node, service: service, path: path))
        } else if let route = AppRoute(address, from: node, paired: paired) {
            self = .app(route)
        } else if ["http", "https", "mailto"].contains(address.scheme?.lowercased()) {
            self = .away(address)
        } else {
            return nil
        }
    }
}
