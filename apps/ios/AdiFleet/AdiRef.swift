import Foundation
import SwiftUI

// MARK: - Unified native navigation routes

struct TaskRoute: Hashable {
    let node: String
    let taskID: String
}

struct KnowledgeRoute: Hashable {
    let node: String
    let base: String
    var noteID: String? = nil
}

struct FileRoute: Hashable {
    let node: String
    let path: String
    var isDirectory: Bool = false
    var line: Int? = nil
}

/// Every native screen a link or button inside the app can navigate to.
enum AdiDestination: Hashable {
    case chat(ChatRoute)
    case task(TaskRoute)
    case knowledge(KnowledgeRoute)
    case file(FileRoute)
    case app(AppRoute)
}

// MARK: - ADI Custom Links & Blocks (`[[adi:kind:target|Label]]` / `![[adi:...]]`)

/// A parsed ADI entity reference, matching `apps/primary-ui/frontend/src/lib/adi-refs.ts`.
struct AdiRef: Equatable, Hashable, Sendable {
    enum Kind: String, Equatable, Hashable, Sendable {
        case chat
        case customChat = "custom-chat"
        case task
        case knowledge
        case agent
        case file
        case app

        var label: String {
            switch self {
            case .chat: "Chat"
            case .customChat: "Room"
            case .task: "Task"
            case .knowledge: "Knowledge"
            case .agent: "Agent"
            case .file: "File"
            case .app: "App"
            }
        }

        var icon: Lucide {
            switch self {
            case .chat, .customChat: .messageSquare
            case .task: .listTree
            case .knowledge: .bookOpen
            case .agent: .bot
            case .file: .fileText
            case .app: .layoutGrid
            }
        }

        static func parse(_ raw: String) -> Kind? {
            switch raw.trimmingCharacters(in: .whitespaces).lowercased() {
            case "chat", "conversation", "thread": .chat
            case "custom-chat", "custom_chat", "room", "group-chat": .customChat
            case "task": .task
            case "knowledge", "kb", "note": .knowledge
            case "agent": .agent
            case "file": .file
            case "app", "dashboard": .app
            default: nil
            }
        }
    }

    let kind: Kind
    /// Primary identifier without `@node` suffix (e.g. `ADI-11`, `agent/runId`, `global/notes/id`, `path/to/file`).
    let target: String
    /// Optional paired machine petname (`@<node>`).
    let source: String?
    /// Optional human-readable label (`|Label`).
    let label: String?
    /// True for standalone `![[...]]` embeds.
    let embed: Bool

    /// Human-readable primary text shown on an inline pill or block card.
    var displayTitle: String {
        if let label, !label.trimmingCharacters(in: .whitespaces).isEmpty {
            return label
        }
        switch kind {
        case .file:
            let clean = fileComponents.path
            let base = (clean as NSString).lastPathComponent
            if let line = fileComponents.line { return "\(base):\(line)" }
            return base.isEmpty ? clean : base
        case .knowledge:
            let parts = knowledgeComponents
            return parts.noteID ?? parts.base
        case .chat:
            let parts = chatComponents
            if let agent = parts.agent { return "\(agent) · \(parts.runID)" }
            return parts.runID
        default:
            return target
        }
    }

    /// Compact secondary metadata shown under the title on standalone cards.
    var subtitle: String {
        var parts: [String] = [kind.label]
        switch kind {
        case .task:
            if label != nil { parts.append(target) }
        case .knowledge:
            let k = knowledgeComponents
            parts.append(k.noteID != nil ? k.base : target)
        case .file:
            parts.append(fileComponents.path)
        case .chat:
            let c = chatComponents
            if let agent = c.agent { parts.append(agent) }
            parts.append(c.runID)
        default:
            if label != nil { parts.append(target) }
        }
        if let source { parts.append("@\(source)") }
        return parts.joined(separator: " · ")
    }

    var chatComponents: (agent: String?, runID: String) {
        if let slash = target.firstIndex(of: "/"), slash > target.startIndex {
            let agent = String(target[..<slash]).trimmingCharacters(in: .whitespaces)
            let runID = String(target[target.index(after: slash)...]).trimmingCharacters(in: .whitespaces)
            if !agent.isEmpty, !runID.isEmpty { return (agent, runID) }
        }
        return (nil, target)
    }

    var knowledgeComponents: (base: String, noteID: String?) {
        let trimmed = target.trimmingCharacters(in: .whitespaces)
        if let hash = trimmed.firstIndex(of: "#"), hash > trimmed.startIndex {
            let base = String(trimmed[..<hash]).trimmingCharacters(in: .whitespaces)
            let note = String(trimmed[trimmed.index(after: hash)...]).trimmingCharacters(in: .whitespaces)
            return (base, note.isEmpty ? nil : note)
        }
        let parts = trimmed.split(separator: "/").map(String.init)
        guard !parts.isEmpty else { return (trimmed, nil) }
        let scoped = parts[0] == "global" || parts[0].hasPrefix("project:") || parts[0].hasPrefix("agent:")
        if parts.count == 1 { return (parts[0], nil) }
        if parts.count == 2 {
            return scoped ? ("\(parts[0])/\(parts[1])", nil) : (parts[0], parts[1])
        }
        if scoped {
            return ("\(parts[0])/\(parts[1])", parts.dropFirst(2).joined(separator: "/"))
        }
        return (parts.dropLast().joined(separator: "/"), parts.last)
    }

    var fileComponents: (path: String, line: Int?) {
        var pathPart = target
        var line: Int?
        if let colon = pathPart.lastIndex(of: ":") {
            let suffix = String(pathPart[pathPart.index(after: colon)...])
            if let num = Int(suffix), num > 0 {
                line = num
                pathPart = String(pathPart[..<colon])
            }
        }
        while pathPart.hasPrefix("/") { pathPart.removeFirst() }
        return (pathPart, line)
    }

    /// Encode into an internal `adiref://` URL for inline `AttributedString` links.
    var internalURL: URL? {
        var components = URLComponents()
        components.scheme = "adiref"
        components.host = kind.rawValue
        var items = [URLQueryItem(name: "target", value: target)]
        if let source { items.append(URLQueryItem(name: "source", value: source)) }
        if let label { items.append(URLQueryItem(name: "label", value: label)) }
        components.queryItems = items
        return components.url
    }

    static func decodeURL(_ url: URL) -> AdiRef? {
        guard url.scheme?.lowercased() == "adiref",
              let host = url.host,
              let kind = Kind(rawValue: host),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let target = components.queryItems?.first(where: { $0.name == "target" })?.value,
              !target.isEmpty
        else { return nil }
        let source = components.queryItems?.first(where: { $0.name == "source" })?.value
        let label = components.queryItems?.first(where: { $0.name == "label" })?.value
        return AdiRef(kind: kind, target: target, source: source, label: label, embed: false)
    }

    /// Resolve this reference to a native destination on `defaultNode` (or `@source` if paired).
    func destination(defaultNode: String, paired: [String]) -> AdiDestination {
        let node: String
        if let source, paired.contains(source) {
            node = source
        } else {
            node = defaultNode
        }
        switch kind {
        case .chat:
            let c = chatComponents
            if let agent = c.agent {
                return .chat(ChatRoute(node: node, agent: agent, runID: c.runID, title: displayTitle))
            }
            // No agent prefix in token — open directly in the control panel's /chats/<runId> route
            // (or resolve via ChatStore when available).
            let encoded = c.runID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? c.runID
            return .app(AppRoute(node: node, service: "app", path: "/chats/\(encoded)"))
        case .customChat:
            let encoded = target.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? target
            return .app(AppRoute(node: node, service: "app", path: "/chats/custom/\(encoded)"))
        case .task:
            return .task(TaskRoute(node: node, taskID: target))
        case .knowledge:
            let k = knowledgeComponents
            return .knowledge(KnowledgeRoute(node: node, base: k.base, noteID: k.noteID))
        case .agent:
            return .chat(ChatRoute(node: node, agent: target, runID: nil, title: label ?? target))
        case .file:
            let f = fileComponents
            let isDir = f.path.hasSuffix("/") || f.path.isEmpty
            let clean = isDir ? String(f.path.dropLast()) : f.path
            return .file(FileRoute(node: node, path: clean, isDirectory: isDir, line: f.line))
        case .app:
            return .app(AppRoute(node: node, service: target))
        }
    }

    // MARK: - Parsing

    private static let tokenRegex = try! NSRegularExpression(
        pattern: #"(!?)\[\[adi:([a-zA-Z][a-zA-Z0-9_-]*):([^\]|\r\n]+?)(?:\|([^\]\r\n]+?))?\]\]"#
    )
    private static let nodeSuffixRegex = try! NSRegularExpression(
        pattern: #"@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$"#
    )

    /// Parse a line that consists solely of a single `[[adi:...]]` or `![[adi:...]]` token.
    static func parseStandalone(_ line: String) -> AdiRef? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("[[adi:") || trimmed.hasPrefix("![[adi:"),
              trimmed.hasSuffix("]]")
        else { return nil }
        let ns = trimmed as NSString
        let matches = tokenRegex.matches(in: trimmed, range: NSRange(location: 0, length: ns.length))
        guard matches.count == 1, matches[0].range.location == 0, matches[0].range.length == ns.length else {
            return nil
        }
        return fromMatch(matches[0], in: ns)
    }

    /// Replace every `[[adi:...]]` token in inline markdown text with a clickable `[label](adiref://...)` link.
    static func rewriteInlineTokens(_ text: String) -> String {
        guard text.contains("[[adi:") else { return text }
        let ns = text as NSString
        let matches = tokenRegex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return text }
        var out = text
        for match in matches.reversed() {
            guard let ref = fromMatch(match, in: ns), let url = ref.internalURL else { continue }
            let escapedLabel = ref.displayTitle
                .replacingOccurrences(of: "[", with: "\\[")
                .replacingOccurrences(of: "]", with: "\\]")
            let replacement = "[\(escapedLabel)](\(url.absoluteString))"
            if let range = Range(match.range, in: out) {
                out.replaceSubrange(range, with: replacement)
            }
        }
        return out
    }

    /// Clean `[[adi:...]]` tokens out of plain text (conversation titles, previews).
    static func cleanPlainText(_ text: String) -> String {
        guard text.contains("[[adi:") else { return text }
        let ns = text as NSString
        let matches = tokenRegex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return text }
        var out = text
        for match in matches.reversed() {
            guard let ref = fromMatch(match, in: ns), let range = Range(match.range, in: out) else { continue }
            out.replaceSubrange(range, with: ref.displayTitle)
        }
        return out
    }

    /// Interpret a regular markdown link URL pointing at a panel route (`/files?path=...`, `/tasks/...`,
    /// `/chats/...`, `/knowledge?...`, or `http(s)://app.adi/...` / `http(s)://app.<node>.n.adi/...`).
    static func resolveURL(
        _ url: URL,
        defaultNode: String,
        paired: [String],
        chatLookup: ((String, String) -> Chat?)? = nil
    ) -> AdiDestination? {
        if let ref = decodeURL(url) {
            if ref.kind == .chat {
                let targetNode = (ref.source.flatMap { paired.contains($0) ? $0 : nil }) ?? defaultNode
                let c = ref.chatComponents
                if c.agent == nil, let found = chatLookup?(targetNode, c.runID) {
                    return .chat(ChatRoute(
                        node: found.node, agent: found.agent, runID: found.runID, title: found.title))
                }
            }
            return ref.destination(defaultNode: defaultNode, paired: paired)
        }

        // Relative panel links emitted by agents (e.g. `[adi-agent.toml](/files?path=agents/adi-agent.toml)`).
        if url.scheme == nil, let components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            return destinationForPanelPath(
                components, node: defaultNode, chatLookup: chatLookup)
        }

        // Full `http(s)://<service>.adi/...` or `http(s)://<service>.<node>.n.adi/...` URLs.
        if let appRoute = AppRoute(url, from: defaultNode, paired: paired) {
            if appRoute.service == "app",
               let components = URLComponents(string: "http://app.adi\(appRoute.path)"),
               let native = destinationForPanelPath(components, node: appRoute.node, chatLookup: chatLookup)
            {
                return native
            }
            return .app(appRoute)
        }

        return nil
    }

    private static func destinationForPanelPath(
        _ components: URLComponents,
        node: String,
        chatLookup: ((String, String) -> Chat?)?
    ) -> AdiDestination? {
        let path = components.path
        let query = components.queryItems ?? []
        let queryNode = query.first(where: { $0.name == "node" })?.value
        let targetNode = (queryNode?.isEmpty == false ? queryNode : nil) ?? node

        if path == "/files" || path.hasPrefix("/files/") {
            if let filePath = query.first(where: { $0.name == "path" })?.value {
                let clean = filePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                let line = query.first(where: { $0.name == "line" })?.value.flatMap(Int.init)
                return .file(FileRoute(node: targetNode, path: clean, isDirectory: false, line: line))
            }
            return .file(FileRoute(node: targetNode, path: "", isDirectory: true))
        }

        if path == "/tasks" {
            if let taskID = query.first(where: { $0.name == "task" || $0.name == "id" })?.value, !taskID.isEmpty {
                return .task(TaskRoute(node: targetNode, taskID: taskID))
            }
        } else if path.hasPrefix("/tasks/") {
            let taskID = String(path.dropFirst("/tasks/".count))
            if !taskID.isEmpty, !taskID.contains("/") {
                return .task(TaskRoute(node: targetNode, taskID: taskID))
            }
        }

        if path == "/knowledge" || path.hasPrefix("/knowledge/") {
            if let base = query.first(where: { $0.name == "base" })?.value, !base.isEmpty {
                let noteID = query.first(where: { $0.name == "note" || $0.name == "id" })?.value
                return .knowledge(KnowledgeRoute(node: targetNode, base: base, noteID: noteID))
            }
        }

        if path.hasPrefix("/chats/") {
            let rest = String(path.dropFirst("/chats/".count))
            if !rest.isEmpty, !rest.hasPrefix("custom/"), !rest.contains("/") {
                if let agent = query.first(where: { $0.name == "agent" })?.value, !agent.isEmpty {
                    return .chat(ChatRoute(node: targetNode, agent: agent, runID: rest, title: rest))
                }
                if let found = chatLookup?(targetNode, rest) {
                    return .chat(ChatRoute(
                        node: found.node, agent: found.agent, runID: found.runID, title: found.title))
                }
            }
        }

        if path == "/chats", let agent = query.first(where: { $0.name == "agent" })?.value, !agent.isEmpty {
            return .chat(ChatRoute(node: targetNode, agent: agent, runID: nil, title: agent))
        }

        return nil
    }

    private static func fromMatch(_ match: NSTextCheckingResult, in ns: NSString) -> AdiRef? {
        let embed = ns.substring(with: match.range(at: 1)) == "!"
        let kindRaw = ns.substring(with: match.range(at: 2))
        let targetRaw = ns.substring(with: match.range(at: 3)).trimmingCharacters(in: .whitespaces)
        let label: String? = match.range(at: 4).location != NSNotFound
            ? ns.substring(with: match.range(at: 4)).trimmingCharacters(in: .whitespaces)
            : nil
        guard let kind = Kind.parse(kindRaw), !targetRaw.isEmpty else { return nil }

        var target = targetRaw
        var source: String?
        let tNS = targetRaw as NSString
        if let suffix = nodeSuffixRegex.firstMatch(in: targetRaw, range: NSRange(location: 0, length: tNS.length)),
           suffix.range.location > 0
        {
            target = tNS.substring(to: suffix.range.location)
            source = tNS.substring(with: suffix.range(at: 1))
        }
        guard !target.isEmpty else { return nil }
        return AdiRef(kind: kind, target: target, source: source, label: label, embed: embed)
    }
}

/// Standalone resource card rendered for `![[adi:...]]` or a solo `[[adi:...]]` line.
struct AdiRefCard: View {
    let ref: AdiRef
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            if let url = ref.internalURL { openURL(url) }
        } label: {
            HStack(spacing: 10) {
                LucideIcon(icon: ref.kind.icon, size: .md)
                    .foregroundStyle(ADI.ink2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(ref.displayTitle)
                        .font(ADI.sans(14, .medium))
                        .foregroundStyle(ADI.ink)
                        .lineLimit(1)
                    Text(ref.subtitle)
                        .font(ref.kind == .file || ref.kind == .task ? ADI.mono(11.5) : ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                LucideIcon(icon: .chevronRight, size: .sm)
                    .foregroundStyle(ADI.ink3)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(ADI.line, lineWidth: 1))
            .contentShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
    }
}
