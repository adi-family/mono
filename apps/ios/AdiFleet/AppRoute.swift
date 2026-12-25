import Foundation

/// A page of a service on a node: where a tile on the apps screen leads, and a link that names one.
struct AppRoute: Hashable, Identifiable {
    let node: String
    let service: String
    /// With the query and the fragment, as an address has them.
    var path = "/"

    var id: Self { self }
}

extension AppRoute {
    /// The page that `address` names on a machine this phone can reach: `<service>.adi` is on `node`,
    /// the machine the link comes from, and `<service>.<name>.n.adi` on the one paired as `name`.
    /// Only a machine can resolve such a name, so the phone's browser would find nothing there.
    ///
    /// A service can have dots in its name: `app.nosh.adi` is the service `app.nosh`. This is how the
    /// mesh reads these names too (`parse_fleet_host` in `adi-mesh`).
    init?(_ address: URL, from node: String, paired: [String]) {
        guard let parts = URLComponents(url: address, resolvingAgainstBaseURL: true),
              ["http", "https"].contains(parts.scheme?.lowercased()),
              var labels = parts.encodedHost?.lowercased().split(separator: ".").map(String.init),
              labels.popLast() == "adi"
        else { return nil }
        var owner = node
        if labels.last == "n" {
            labels.removeLast()
            guard let name = labels.popLast(), paired.contains(name) else { return nil }
            owner = name
        }
        guard !labels.isEmpty else { return nil }
        // Still percent-encoded: decoded, a `%2F` or a `%3F` would become part of the address.
        var path = parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
        if let query = parts.percentEncodedQuery { path += "?\(query)" }
        if let fragment = parts.percentEncodedFragment { path += "#\(fragment)" }
        self.init(node: owner, service: labels.joined(separator: "."), path: path)
    }
}
