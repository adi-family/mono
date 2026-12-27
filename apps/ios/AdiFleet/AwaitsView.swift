import SwiftUI

/// One pending await paired with the conversation and machine waiting on it.
struct PendingAwait: Identifiable, Hashable {
    let node: String
    let agent: String
    let runID: String
    let chatTitle: String
    let item: AgentAwait

    var id: String { "\(node)/\(agent)/\(runID)/\(item.id)" }
}

/// Turns raw `AgentAwait` wire payloads into concise human-friendly lines, mirroring
/// `apps/primary-ui/frontend/src/lib/app-chat-awaits.ts`.
enum AwaitFormatter {
    struct Formatted {
        let id: String
        let label: String
        let summaryLabel: String
        let detail: String?
        let meta: String?
        let target: ChatRoute?
    }

    private static let startedAgentRegex = try! NSRegularExpression(
        pattern: #"^You started agent\s+([^\s(]+)\s+\(run\s+([^)]+)\)(?:\s+with:)?\s*"#,
        options: .caseInsensitive
    )
    private static let boilerplateRegex = try! NSRegularExpression(
        pattern: #"(?:\r?\n){1,2}This wake fires on\b[\s\S]*$|\s+This wake fires on any of four things:[\s\S]*$"#,
        options: .caseInsensitive
    )

    static func format(_ item: AgentAwait, node: String, now: UInt64 = UInt64(Date().timeIntervalSince1970)) -> Formatted {
        if let target = extractTarget(item, node: node) {
            let prompt = stripStartedAgent(stripBoilerplate(item.note))
            let detail = prompt.isEmpty ? nil : truncate(prompt, max: 140)
            let summaryExcerpt = prompt.isEmpty ? "" : truncate(prompt, max: 84)
            let summaryLabel = summaryExcerpt.isEmpty ? "Agent \(target.agent)" : "\(target.agent) — \(summaryExcerpt)"
            let meta = timingMeta(item, now: now, includeEventSummary: false)
            return Formatted(
                id: item.id,
                label: "Agent \(target.agent)",
                summaryLabel: summaryLabel,
                detail: detail,
                meta: meta,
                target: target
            )
        }

        let cleanedNote = stripBoilerplate(item.note)
        let rawSummary = compact(item.summary)
        let primary = !cleanedNote.isEmpty
            ? cleanedNote
            : (!rawSummary.isEmpty ? rawSummary : "Waiting for a background task to finish.")
        let label = truncate(primary, max: 140)
        let summaryLabel = truncate(primary, max: 84)
        let includeEventSummary = !cleanedNote.isEmpty && !rawSummary.isEmpty
            && rawSummary != label && item.at == nil && item.every == nil
        let meta = timingMeta(item, now: now, includeEventSummary: includeEventSummary)
        return Formatted(
            id: item.id,
            label: label,
            summaryLabel: summaryLabel,
            detail: nil,
            meta: meta,
            target: nil
        )
    }

    private static func extractTarget(_ item: AgentAwait, node: String) -> ChatRoute? {
        var agent = item.when["agent"]?.trimmingCharacters(in: .whitespaces)
        var runID = item.when["run_id"]?.trimmingCharacters(in: .whitespaces)

        if agent == nil || agent?.isEmpty == true || runID == nil || runID?.isEmpty == true {
            if let range = item.summary.range(of: "carrying ") {
                let carrying = String(item.summary[range.upperBound...])
                if agent == nil || agent?.isEmpty == true {
                    agent = firstCapture(#"\bagent=([^\s,]+)"#, in: carrying)
                }
                if runID == nil || runID?.isEmpty == true {
                    runID = firstCapture(#"\brun_id=([^\s,]+)"#, in: carrying)
                }
            }
        }

        if agent == nil || agent?.isEmpty == true || runID == nil || runID?.isEmpty == true {
            let trimmed = item.note.trimmingCharacters(in: .whitespacesAndNewlines)
            let ns = trimmed as NSString
            if let m = startedAgentRegex.firstMatch(in: trimmed, range: NSRange(location: 0, length: ns.length)) {
                if agent == nil || agent?.isEmpty == true { agent = ns.substring(with: m.range(at: 1)) }
                if runID == nil || runID?.isEmpty == true { runID = ns.substring(with: m.range(at: 2)) }
            }
        }

        guard let agent, !agent.isEmpty, let runID, !runID.isEmpty else { return nil }
        return ChatRoute(node: node, agent: agent, runID: runID, title: agent)
    }

    private static func stripBoilerplate(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let ns = trimmed as NSString
        return boilerplateRegex
            .stringByReplacingMatches(in: trimmed, range: NSRange(location: 0, length: ns.length), withTemplate: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func stripStartedAgent(_ text: String) -> String {
        let ns = text as NSString
        return startedAgentRegex
            .stringByReplacingMatches(in: text, range: NSRange(location: 0, length: ns.length), withTemplate: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func firstCapture(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let ns = text as NSString
        guard let m = regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)),
              m.numberOfRanges > 1, m.range(at: 1).location != NSNotFound
        else { return nil }
        return ns.substring(with: m.range(at: 1))
    }

    private static func timingMeta(_ item: AgentAwait, now: UInt64, includeEventSummary: Bool) -> String? {
        var parts: [String] = []
        if let at = item.at {
            if at <= now {
                parts.append("due now")
            } else {
                parts.append("next in \(shortDuration(at - now))")
            }
        }
        if let every = item.every, every > 0 {
            parts.append("every \(shortDuration(every))")
        }
        if includeEventSummary {
            if !item.events.isEmpty {
                let text = item.events.count <= 2
                    ? item.events.joined(separator: ", ")
                    : "\(item.events[0]) +\(item.events.count - 1)"
                parts.append("on \(text)")
            } else {
                let cleaned = compact(item.summary.replacingOccurrences(
                    of: #",\s*if the check passes$"#, with: "", options: [.regularExpression, .caseInsensitive]))
                if !cleaned.isEmpty { parts.append(cleaned) }
            }
        }
        if item.createdAt > 0, now > item.createdAt, now - item.createdAt >= 60 {
            parts.append("waiting \(shortDuration(now - item.createdAt))")
        }
        if let exp = item.expiresAt, exp > now, exp - now < 6 * 3600 {
            parts.append("expires in \(shortDuration(exp - now))")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func shortDuration(_ seconds: UInt64) -> String {
        if seconds < 60 { return "\(seconds)s" }
        if seconds < 3600 { return "\(seconds / 60)m" }
        if seconds < 86400 {
            let h = seconds / 3600
            let m = (seconds % 3600) / 60
            return m >= 5 ? "\(h)h \(m)m" : "\(h)h"
        }
        return "\(seconds / 86400)d"
    }

    private static func compact(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    }

    private static func truncate(_ text: String, max limit: Int) -> String {
        let flat = compact(text)
        guard flat.count > limit else { return flat }
        let prefix = String(flat.prefix(limit))
        let cut: String
        if let space = prefix.lastIndex(of: " "), prefix.distance(from: prefix.startIndex, to: space) >= Int(Double(limit) * 0.6) {
            cut = String(prefix[..<space])
        } else {
            cut = prefix
        }
        return cut.trimmingCharacters(in: CharacterSet(charactersIn: ".,;:—–- ")) + "…"
    }
}

// MARK: - Global Awaits List

/// Every active await across all paired machines and conversations.
struct AwaitsView: View {
    let model: FleetModel
    let store: ChatStore
    let tasks: TaskStore
    let knowledge: KnowledgeStore

    @Environment(\.scenePhase) private var scenePhase
    @State private var path = NavigationPath()
    @State private var query = ""
    @State private var selectedNode: String?
    @State private var cancelling: Set<String> = []
    @State private var failure: String?

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.nodes.isEmpty {
                    emptyUnpaired
                } else if shown.isEmpty {
                    emptyQuiet
                } else {
                    list
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(ADI.bg)
            .navigationTitle("Awaits")
            .adiInlineTitle()
            .toolbar {
                if model.nodes.count > 1 {
                    ToolbarItem(placement: .adiLeading) {
                        Menu {
                            Button("All machines") { selectedNode = nil }
                            ForEach(model.nodes) { node in
                                Button(node.petname) { selectedNode = node.petname }
                            }
                        } label: {
                            Label {
                                Text(selectedNode ?? "All machines")
                            } icon: {
                                LucideIcon(icon: .listFilter)
                                    .foregroundStyle(selectedNode == nil ? ADI.ink3 : ADI.ink)
                            }
                            .labelStyle(.iconOnly)
                        }
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task { await store.refresh(model.nodes) }
                    } label: {
                        LucideIcon(icon: .refreshCw, label: "Refresh awaits")
                    }
                    .disabled(model.nodes.isEmpty)
                }
            }
            .adiDestinations(model: model, chats: store, tasks: tasks, knowledge: knowledge) {
                path.append($0)
            }
            .alert(
                "Could not cancel await",
                isPresented: .init(get: { failure != nil }, set: { if !$0 { failure = nil } })
            ) {
                Button("OK", role: .cancel) { failure = nil }
            } message: {
                Text(failure ?? "")
            }
        }
        .task(id: model.nodes.map(\.petname)) {
            guard !model.nodes.isEmpty else { return }
            while !Task.isCancelled {
                if scenePhase == .active {
                    await store.refresh(model.nodes)
                }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private var shown: [PendingAwait] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return store.allAwaits.filter { pending in
            if let selectedNode, pending.node != selectedNode { return false }
            guard !needle.isEmpty else { return true }
            let formatted = AwaitFormatter.format(pending.item, node: pending.node)
            return pending.chatTitle.localizedCaseInsensitiveContains(needle)
                || pending.agent.localizedCaseInsensitiveContains(needle)
                || pending.node.localizedCaseInsensitiveContains(needle)
                || formatted.label.localizedCaseInsensitiveContains(needle)
                || (formatted.detail ?? "").localizedCaseInsensitiveContains(needle)
                || pending.item.summary.localizedCaseInsensitiveContains(needle)
        }
    }

    private var emptyUnpaired: some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .clock, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text("No nodes yet")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text("Pair a machine on the Fleet tab to see active agent awaits here.")
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
        }
        .padding(32)
    }

    private var emptyQuiet: some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .clock, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text(query.isEmpty ? "No active awaits" : "No matching awaits")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text(query.isEmpty
                ? "When an agent waits on a timer, event, sub-agent run, or approval, it shows up here."
                : "Nothing matches “\(query)”.")
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
        }
        .padding(32)
    }

    private var list: some View {
        List {
            ForEach(shown) { pending in
                let formatted = AwaitFormatter.format(pending.item, node: pending.node)
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        path.append(AdiDestination.chat(ChatRoute(
                            node: pending.node,
                            agent: pending.agent,
                            runID: pending.runID,
                            title: pending.chatTitle
                        )))
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                StatusDot(color: pending.item.adiReport != nil || pending.item.mcpAuth != nil ? ADI.warn : ADI.ink3)
                                Text(formatted.label)
                                    .font(ADI.sans(14.5, .medium))
                                    .foregroundStyle(ADI.ink)
                                    .lineLimit(2)
                                Spacer(minLength: 8)
                                if cancelling.contains(pending.id) {
                                    ProgressView().controlSize(.mini)
                                }
                            }
                            if let detail = formatted.detail {
                                Text(detail)
                                    .font(ADI.TextStyle.small)
                                    .foregroundStyle(ADI.ink2)
                                    .lineLimit(2)
                            }
                            HStack(spacing: 6) {
                                Text(pending.chatTitle)
                                    .foregroundStyle(ADI.ink2)
                                    .lineLimit(1)
                                Text("·")
                                Text(pending.agent)
                                    .lineLimit(1)
                                if model.nodes.count > 1 {
                                    Text("·")
                                    Text(pending.node)
                                        .lineLimit(1)
                                }
                            }
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                            if let meta = formatted.meta {
                                Text(meta)
                                    .font(ADI.TextStyle.label.monospacedDigit())
                                    .foregroundStyle(ADI.ink3)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    HStack(spacing: 8) {
                        if let target = formatted.target {
                            Button {
                                path.append(AdiDestination.chat(target))
                            } label: {
                                HStack(spacing: 5) {
                                    LucideIcon(icon: .bot, size: .sm)
                                    Text(target.agent)
                                        .font(ADI.mono(11.5))
                                    LucideIcon(icon: .arrowUpRight, size: .sm)
                                }
                                .foregroundStyle(ADI.ink2)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(ADI.chip, in: RoundedRectangle(cornerRadius: ADI.Radius.sm))
                            }
                            .buttonStyle(.plain)
                        }
                        Spacer(minLength: 0)
                        Button {
                            cancel(pending)
                        } label: {
                            HStack(spacing: 4) {
                                LucideIcon(icon: .x, size: .sm)
                                Text("Ignore")
                            }
                        }
                        .buttonStyle(.adi(.quiet, .small))
                        .disabled(cancelling.contains(pending.id))
                    }
                }
                .padding(.vertical, 4)
                .adiRow()
                .swipeActions {
                    Button("Ignore", role: .destructive) { cancel(pending) }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .searchable(text: $query, prompt: "Search awaits")
        .refreshable { await store.refresh(model.nodes) }
    }

    private func cancel(_ pending: PendingAwait) {
        guard !cancelling.contains(pending.id) else { return }
        cancelling.insert(pending.id)
        Task {
            defer { cancelling.remove(pending.id) }
            if let error = await store.ignoreAwait(pending) {
                failure = error
            }
        }
    }
}

// MARK: - In-chat Awaits Panel (above the composer)

/// Collapsible list of active awaits on the currently open chat, plus report/OAuth action cards.
struct ChatAwaitsPanel: View {
    let node: String
    let awaits: [AgentAwait]
    let onIgnore: (String) async -> Void
    let onApproveReport: (String) async -> Void
    let onDeclineReport: (String) async -> Void
    let onOpenTarget: (ChatRoute) -> Void
    let onOpenPanel: () -> Void

    @State private var expanded = false
    @State private var busyIDs: Set<String> = []

    private var reportAwaits: [AgentAwait] { awaits.filter { $0.adiReport != nil } }
    private var authAwaits: [AgentAwait] { awaits.filter { $0.mcpAuth != nil } }
    private var regularAwaits: [AgentAwait] { awaits.filter { $0.adiReport == nil && $0.mcpAuth == nil } }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(reportAwaits) { item in
                if let report = item.adiReport {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            StatusDot(color: ADI.warn)
                            Text("Confirm report · \(report.kind)")
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                        }
                        Text(report.title)
                            .font(ADI.sans(14, .medium))
                            .foregroundStyle(ADI.ink)
                        if !report.description.isEmpty {
                            Text(report.description)
                                .font(ADI.TextStyle.small)
                                .foregroundStyle(ADI.ink2)
                                .lineLimit(4)
                        }
                        HStack(spacing: 8) {
                            Button("Send report") {
                                runBusy(item.id) { await onApproveReport(item.id) }
                            }
                            .buttonStyle(.adi(.strong, .small))
                            .disabled(busyIDs.contains(item.id))
                            Button("Decline") {
                                runBusy(item.id) { await onDeclineReport(item.id) }
                            }
                            .buttonStyle(.adi(.quiet, .small))
                            .disabled(busyIDs.contains(item.id))
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(ADI.lineStrong, lineWidth: 1))
                }
            }

            ForEach(authAwaits) { item in
                if let auth = item.mcpAuth {
                    HStack(spacing: 8) {
                        StatusDot(color: ADI.warn)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Sign in required · \(auth.serverName ?? auth.server)")
                                .font(ADI.sans(13.5, .medium))
                                .foregroundStyle(ADI.ink)
                            Text("Finish OAuth sign-in in the control panel.")
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                        }
                        Spacer(minLength: 6)
                        Button("Open") { onOpenPanel() }
                            .buttonStyle(.adi(.normal, .small))
                        Button {
                            runBusy(item.id) { await onIgnore(item.id) }
                        } label: {
                            LucideIcon(icon: .x, size: .sm, label: "Cancel auth wait")
                        }
                        .buttonStyle(.adi(.quiet, .small))
                        .disabled(busyIDs.contains(item.id))
                    }
                    .padding(10)
                    .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(ADI.lineStrong, lineWidth: 1))
                }
            }

            if !regularAwaits.isEmpty {
                let first = AwaitFormatter.format(regularAwaits[0], node: node)
                VStack(alignment: .leading, spacing: 0) {
                    Button {
                        expanded.toggle()
                    } label: {
                        HStack(spacing: 8) {
                            LucideIcon(icon: .clock, size: .sm)
                                .foregroundStyle(ADI.ink3)
                            Text(regularAwaits.count == 1
                                ? first.summaryLabel
                                : "Waiting on \(regularAwaits.count) awaits")
                                .font(ADI.TextStyle.small)
                                .foregroundStyle(ADI.ink2)
                                .lineLimit(1)
                            Spacer(minLength: 6)
                            if regularAwaits.count == 1, let meta = first.meta {
                                Text(meta)
                                    .font(ADI.TextStyle.label.monospacedDigit())
                                    .foregroundStyle(ADI.ink3)
                                    .lineLimit(1)
                            }
                            LucideIcon(icon: expanded ? .chevronDown : .chevronRight, size: .sm)
                                .foregroundStyle(ADI.ink3)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if expanded {
                        ForEach(regularAwaits) { item in
                            let f = AwaitFormatter.format(item, node: node)
                            Hairline()
                            HStack(alignment: .top, spacing: 8) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(f.label)
                                        .font(ADI.sans(13, .medium))
                                        .foregroundStyle(ADI.ink)
                                    if let detail = f.detail {
                                        Text(detail)
                                            .font(ADI.TextStyle.label)
                                            .foregroundStyle(ADI.ink2)
                                            .lineLimit(2)
                                    }
                                    HStack(spacing: 8) {
                                        if let target = f.target {
                                            Button {
                                                onOpenTarget(target)
                                            } label: {
                                                HStack(spacing: 4) {
                                                    LucideIcon(icon: .bot, size: .sm)
                                                    Text(target.agent)
                                                        .font(ADI.mono(11.5))
                                                    LucideIcon(icon: .arrowUpRight, size: .sm)
                                                }
                                                .foregroundStyle(ADI.ink2)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(ADI.chip, in: RoundedRectangle(cornerRadius: ADI.Radius.sm))
                                            }
                                            .buttonStyle(.plain)
                                        }
                                        if let meta = f.meta {
                                            Text(meta)
                                                .font(ADI.TextStyle.label.monospacedDigit())
                                                .foregroundStyle(ADI.ink3)
                                        }
                                    }
                                }
                                Spacer(minLength: 6)
                                Button {
                                    runBusy(item.id) { await onIgnore(item.id) }
                                } label: {
                                    if busyIDs.contains(item.id) {
                                        ProgressView().controlSize(.mini)
                                    } else {
                                        LucideIcon(icon: .x, size: .sm, label: "Ignore await")
                                            .foregroundStyle(ADI.ink3)
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(busyIDs.contains(item.id))
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                        }
                    }
                }
                .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(ADI.line, lineWidth: 1))
            }
        }
    }

    private func runBusy(_ id: String, _ action: @escaping () async -> Void) {
        guard !busyIDs.contains(id) else { return }
        busyIDs.insert(id)
        Task {
            defer { busyIDs.remove(id) }
            await action()
        }
    }
}
