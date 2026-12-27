import SwiftUI

/// A link that opens one service on one node — and the sheet that explains how to put it on the
/// Home Screen.
///
/// **iOS gives an app no way to place a Home Screen icon.** Only Safari and the Shortcuts app may,
/// and Apple has said there are no plans to open that up. So this does not pretend to: it produces
/// the one thing a Shortcut needs — a URL — and tells the reader the three taps that turn it into
/// an icon. Dressing that up as a one-tap button the app cannot honour would be worse than saying
/// what it is.
///
/// The URL is a private scheme rather than a universal link because a universal link needs a domain
/// serving an `apple-app-site-association` file, and a viewer that reaches its machines by key over
/// the mesh has no business requiring a website to open one of them.
enum HomeScreenLink {
    /// The scheme declared in `Info.plist`.
    static let scheme = "adifleet"
    /// The shared ADI deep-link scheme (`adi://marketplace/install?...`), opened on a paired
    /// machine's `app` service.
    static let appScheme = "adi"

    /// The link that opens `service` on `node`.
    ///
    /// Both are percent-encoded even though a petname is one DNS label and a service label is
    /// nearly always one too: `AnyServiceView` lets a person type the service by hand, and a
    /// stray space there must not produce a URL that silently fails to parse.
    static func url(node: String, service: String) -> URL? {
        var components = URLComponents()
        components.scheme = scheme
        components.host = "open"
        components.queryItems = [
            URLQueryItem(name: "node", value: node),
            URLQueryItem(name: "service", value: service),
        ]
        return components.url
    }

    /// The `(node, service)` a link names, or `nil` if it is not one of ours.
    ///
    /// Deliberately strict about the host: an `adifleet://` URL that is not `open` is a link from a
    /// future version of this app, and guessing at what it meant is how a deep link ends up opening
    /// the wrong machine.
    static func parse(_ url: URL) -> (node: String, service: String)? {
        guard url.scheme?.lowercased() == scheme, url.host?.lowercased() == "open" else {
            return nil
        }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let value = { (name: String) in
            items.first { $0.name == name }?.value?.trimmingCharacters(in: .whitespaces)
        }
        guard let node = value("node"), !node.isEmpty,
              let service = value("service"), !service.isEmpty
        else {
            return nil
        }
        return (node, service)
    }

    /// Translate a shared `adi://` deep link (such as `adi://marketplace/install?source=...&slug=...`)
    /// into the path+query to open on a paired node's `app` service, plus an optional `node` petname
    /// if the link named one.
    static func parseAppLink(_ url: URL) -> (node: String?, path: String)? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == appScheme
        else {
            return nil
        }

        let host = components.percentEncodedHost ?? ""
        let rawPath = components.percentEncodedPath
        let routePath: String
        if !host.isEmpty {
            routePath = "/\(host)\(rawPath)"
        } else if !rawPath.isEmpty {
            routePath = rawPath.hasPrefix("/") ? rawPath : "/\(rawPath)"
        } else {
            routePath = "/"
        }

        if routePath.split(separator: "/").contains("..") {
            return nil
        }

        var pathWithQuery = routePath
        if let query = components.percentEncodedQuery, !query.isEmpty {
            pathWithQuery += "?\(query)"
        }
        if let fragment = components.percentEncodedFragment, !fragment.isEmpty {
            pathWithQuery += "#\(fragment)"
        }

        let node = components.queryItems?
            .first { $0.name == "node" }?
            .value?
            .trimmingCharacters(in: .whitespaces)
        return (node?.isEmpty == false ? node : nil, pathWithQuery)
    }
}

/// What to do with the link, said in the order a person does it.
struct HomeScreenLinkSheet: View {
    let node: String
    let service: String
    let title: String

    @Environment(\.dismiss) private var dismiss
    @State private var copied = false

    private var link: URL? { HomeScreenLink.url(node: node, service: service) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 32) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("The link")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        Text(link?.absoluteString ?? "—")
                            .font(ADI.TextStyle.mono)
                            .foregroundStyle(ADI.code)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .adiCodeBlock()
                        Text("Opens “\(title)” on \(node) in this app, from anywhere on the phone.")
                            .font(ADI.TextStyle.small)
                            .foregroundStyle(ADI.ink3)
                        Button {
                            if let value = link?.absoluteString {
                                Platform.copy(value)
                                copied = true
                            }
                        } label: {
                            HStack(spacing: 6) {
                                LucideIcon(icon: copied ? .check : .copy)
                                Text(copied ? "Copied" : "Copy link")
                            }
                        }
                        .buttonStyle(.adi())
                        .disabled(link == nil)
                        .padding(.top, 4)
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("Putting it on the Home Screen")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        VStack(alignment: .leading, spacing: 0) {
                            step(1, "Open Shortcuts and add a shortcut.")
                            Hairline()
                            step(2, "Add the action **Open URL** and paste the link.")
                            Hairline()
                            step(3, "Share the shortcut → **Add to Home Screen**, then name it and pick an icon.")
                        }
                        Text("iOS lets only Safari and Shortcuts place an icon, so this app cannot do it for you — but a shortcut that opens this link is indistinguishable once it is there.")
                            .font(ADI.TextStyle.small)
                            .foregroundStyle(ADI.ink3)
                    }
                }
                .padding(20)
            }
            .background(ADI.bg)
            .navigationTitle("Add to Home Screen")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func step(_ n: Int, _ text: LocalizedStringKey) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(n)")
                .font(ADI.TextStyle.label.monospacedDigit())
                .foregroundStyle(ADI.ink3)
                .frame(width: 16, alignment: .trailing)
            Text(text)
                .font(ADI.sans(15))
                .foregroundStyle(ADI.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 10)
    }
}
