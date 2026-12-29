import SwiftUI

/// One notification paired with the machine that produced it.
struct ScopedNotification: Identifiable, Hashable {
    let node: String
    let item: NotificationItemDTO

    var id: String { "\(node)::\(item.id)" }

    var createdDate: Date {
        Date(timeIntervalSince1970: Double(item.createdAt) / 1000.0)
    }

    var isSnoozed: Bool { item.snoozedUntil != nil }

    var isAttention: Bool {
        (item.tier == "blocking" || item.tier == "error") && (!item.read || !item.resolved)
    }

    var cleanConversationTitle: String? {
        guard let raw = item.conversationTitle else { return nil }
        let cleaned = AdiRef.cleanPlainText(raw)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        return cleaned.isEmpty ? nil : cleaned
    }

    var contextSubtitle: String {
        if item.category == "tagged_in_chats" {
            if let room = item.roomTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !room.isEmpty {
                return room
            }
            return "Tagged in chat"
        }
        if let title = cleanConversationTitle {
            return title
        }
        if let agent = item.agent, !agent.isEmpty {
            return agent
        }
        return "Started by me"
    }

    /// Sort priority matching `sortNotifications` in `notifications-api.ts`:
    /// unread blocking → unread error → unread outcome → read → snoozed.
    var sortRank: Int {
        if isSnoozed { return 4 }
        if !item.read && item.tier == "blocking" { return 0 }
        if !item.read && item.tier == "error" { return 1 }
        if !item.read { return 2 }
        return 3
    }
}

/// Every notification across all paired machines, synced with `/api/notifications`.
@MainActor
@Observable
final class NotificationStore {
    private(set) var items: [ScopedNotification] = []
    private(set) var failures: [String: String] = [:]
    private(set) var answered: Set<String> = []
    private(set) var settingsByNode: [String: NotificationSettingsDTO] = [:]
    private(set) var loading = false

    private var byNode: [String: [ScopedNotification]] = [:]

    var activeItems: [ScopedNotification] {
        items.filter { !$0.isSnoozed }
    }

    var attentionItems: [ScopedNotification] {
        activeItems.filter(\.isAttention)
    }

    var unreadCount: Int {
        activeItems.filter { !$0.item.read }.count
    }

    var attentionCount: Int {
        activeItems.filter {
            !$0.item.read && ($0.item.tier == "blocking" || $0.item.tier == "error")
        }.count
    }

    var hasUnreadError: Bool {
        activeItems.contains { !$0.item.read && $0.item.tier == "error" }
    }

    /// Latest future Do Not Disturb timestamp across paired machines, if any.
    var mutedUntil: Date? {
        let nowMs = UInt64(Date().timeIntervalSince1970 * 1000)
        guard let maxMs = settingsByNode.values.compactMap(\.muted_until).filter({ $0 > nowMs }).max() else {
            return nil
        }
        return Date(timeIntervalSince1970: Double(maxMs) / 1000.0)
    }

    func refresh(_ nodes: [Node]) async {
        let known = Set(nodes.map(\.petname))
        for gone in byNode.keys where !known.contains(gone) { byNode[gone] = nil }
        for gone in settingsByNode.keys where !known.contains(gone) { settingsByNode[gone] = nil }
        failures = failures.filter { known.contains($0.key) }
        answered.formIntersection(known)
        loading = true
        defer { loading = false }

        await withTaskGroup(of: Void.self) { group in
            for node in nodes {
                group.addTask { @MainActor in await self.refresh(node.petname) }
            }
        }
        publish()
    }

    func refresh(_ node: String) async {
        do {
            let state = try await NodeAPI(node: node).notifications()
            apply(state, for: node)
            EventLog.shared.succeeded(node, "Notifications")
        } catch {
            failures[node] = error.localizedDescription
            EventLog.shared.failed(node, "Notifications", error.localizedDescription)
        }
        publish()
    }

    @discardableResult
    func ack(_ notification: ScopedNotification, action: String, snoozeMs: UInt64? = nil) async -> String? {
        do {
            let state = try await NodeAPI(node: notification.node).ackNotification(
                action: action,
                id: notification.item.id,
                snoozeMs: snoozeMs
            )
            apply(state, for: notification.node)
            publish()
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    @discardableResult
    func markAllRead(nodes: [Node]) async -> String? {
        let targetNodes = nodes.map(\.petname).filter { petname in
            (byNode[petname] ?? []).contains { !$0.isSnoozed && !$0.item.read }
        }
        let targets = targetNodes.isEmpty ? nodes.map(\.petname) : targetNodes
        var firstError: String?
        await withTaskGroup(of: String?.self) { group in
            for node in targets {
                group.addTask { @MainActor in
                    do {
                        let state = try await NodeAPI(node: node).markAllNotificationsRead()
                        self.apply(state, for: node)
                        return nil
                    } catch {
                        return error.localizedDescription
                    }
                }
            }
            for await err in group {
                if firstError == nil, let err { firstError = err }
            }
        }
        publish()
        return firstError
    }

    @discardableResult
    func setMuted(durationMs: UInt64?, nodes: [Node]) async -> String? {
        let until: UInt64? = durationMs.map { UInt64(Date().timeIntervalSince1970 * 1000) + $0 }
        var firstError: String?
        await withTaskGroup(of: String?.self) { group in
            for node in nodes {
                let petname = node.petname
                group.addTask { @MainActor in
                    var next = self.settingsByNode[petname] ?? NotificationSettingsDTO()
                    next.muted_until = until
                    do {
                        let state = try await NodeAPI(node: petname).saveNotificationSettings(next)
                        self.apply(state, for: petname)
                        return nil
                    } catch {
                        return error.localizedDescription
                    }
                }
            }
            for await err in group {
                if firstError == nil, let err { firstError = err }
            }
        }
        publish()
        return firstError
    }

    @discardableResult
    func answer(_ notification: ScopedNotification, replies: [String]) async -> String? {
        guard let agent = notification.item.agent, !agent.isEmpty,
              let runID = notification.item.runID, !runID.isEmpty,
              let ask = notification.item.ask, !ask.id.isEmpty
        else {
            return "This question can no longer be answered inline."
        }
        do {
            let api = NodeAPI(node: notification.node)
            _ = try await api.answer(
                agent: agent,
                run: runID,
                ask: ask.id,
                replies: replies,
                limit: NodeAPI.page
            )
            if let state = try? await api.ackNotification(action: "read", id: notification.item.id) {
                apply(state, for: notification.node)
                publish()
            } else {
                await refresh(notification.node)
            }
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    private func apply(_ state: NotificationsStateDTO, for node: String) {
        byNode[node] = state.items.map { ScopedNotification(node: node, item: $0) }
        settingsByNode[node] = state.settings
        failures[node] = nil
        answered.insert(node)
    }

    private func publish() {
        items = byNode.values.joined().sorted { lhs, rhs in
            if lhs.sortRank != rhs.sortRank { return lhs.sortRank < rhs.sortRank }
            if lhs.item.createdAt != rhs.item.createdAt { return lhs.item.createdAt > rhs.item.createdAt }
            return lhs.id < rhs.id
        }
    }
}

// MARK: - Notifications List Screen

struct NotificationsView: View {
    enum Filter: Hashable {
        case all, attention
    }

    let model: FleetModel
    let store: NotificationStore
    let chats: ChatStore
    let tasks: TaskStore
    let knowledge: KnowledgeStore

    @Environment(\.scenePhase) private var scenePhase
    @State private var path = NavigationPath()
    @State private var filter: Filter = .all
    @State private var query = ""
    @State private var selectedNode: String?
    @State private var busyIDs: Set<String> = []
    @State private var markingAll = false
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
            .safeAreaInset(edge: .top, spacing: 0) {
                if !model.nodes.isEmpty {
                    VStack(spacing: 0) {
                        filterBar
                        Hairline()
                    }
                }
            }
            .background(ADI.bg)
            .navigationTitle("Notifications")
            .adiInlineTitle()
            .searchable(text: $query, prompt: "Search notifications")
            .toolbar {
                if model.nodes.count > 1 {
                    ToolbarItem(placement: .adiLeading) {
                        Menu {
                            Button("All machines") { selectedNode = nil }
                            ForEach(model.nodes) { node in
                                Button(node.petname) { selectedNode = node.petname }
                            }
                        } label: {
                            LucideIcon(icon: .listFilter, label: selectedNode ?? "All machines")
                                .foregroundStyle(selectedNode == nil ? ADI.ink3 : ADI.ink)
                        }
                    }
                }
                ToolbarItemGroup(placement: .primaryAction) {
                    Button {
                        markAllRead()
                    } label: {
                        if markingAll {
                            ProgressView().controlSize(.small)
                        } else {
                            LucideIcon(icon: .checkCheck, label: "Mark all read")
                                .foregroundStyle(store.unreadCount > 0 ? ADI.ink : ADI.ink3)
                        }
                    }
                    .disabled(markingAll || store.unreadCount == 0 || model.nodes.isEmpty)

                    Menu {
                        Section("Mute desktop & chime") {
                            Button("30 minutes") { setMute(30 * 60 * 1000) }
                            Button("1 hour") { setMute(60 * 60 * 1000) }
                            Button("4 hours") { setMute(4 * 60 * 60 * 1000) }
                            Button("Until tomorrow morning") { setMute(msUntilTomorrowMorning()) }
                            if store.mutedUntil != nil {
                                Button("Resume notifications") { setMute(nil) }
                            }
                        }
                        Divider()
                        Button("Refresh") {
                            Task { await store.refresh(model.nodes) }
                        }
                    } label: {
                        LucideIcon(
                            icon: store.mutedUntil != nil ? .bellOff : .ellipsis,
                            label: store.mutedUntil != nil ? "Notifications muted" : "More notification options"
                        )
                        .foregroundStyle(store.mutedUntil != nil ? ADI.warn : ADI.ink2)
                    }
                    .disabled(model.nodes.isEmpty)
                }
            }
            .adiDestinations(model: model, chats: chats, tasks: tasks, knowledge: knowledge) {
                path.append($0)
            }
            .alert(
                "Notification action failed",
                isPresented: .init(get: { failure != nil }, set: { if !$0 { failure = nil } })
            ) {
                Button("OK", role: .cancel) { failure = nil }
            } message: {
                Text(failure ?? "")
            }
        }
        .task(id: Watch(nodes: model.nodes.map(\.petname), front: path.isEmpty && scenePhase == .active)) {
            guard path.isEmpty, scenePhase == .active, !model.nodes.isEmpty else { return }
            while !Task.isCancelled {
                await store.refresh(model.nodes)
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private struct Watch: Equatable {
        let nodes: [String]
        let front: Bool
    }

    private var shown: [ScopedNotification] {
        let base = filter == .attention ? store.attentionItems : store.activeItems
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return base.filter { entry in
            if let selectedNode, entry.node != selectedNode { return false }
            guard !needle.isEmpty else { return true }
            let item = entry.item
            return item.title.localizedCaseInsensitiveContains(needle)
                || item.body.localizedCaseInsensitiveContains(needle)
                || entry.contextSubtitle.localizedCaseInsensitiveContains(needle)
                || (item.agent ?? "").localizedCaseInsensitiveContains(needle)
                || (item.senderLabel ?? "").localizedCaseInsensitiveContains(needle)
                || entry.node.localizedCaseInsensitiveContains(needle)
        }
    }

    private var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                filterPill(
                    target: .all,
                    title: "All",
                    count: store.unreadCount,
                    dot: nil
                )
                filterPill(
                    target: .attention,
                    title: "Needs attention",
                    count: store.attentionCount,
                    dot: store.attentionCount > 0 ? (store.hasUnreadError ? ADI.err : ADI.warn) : nil
                )
                if let until = store.mutedUntil {
                    Button {
                        setMute(nil)
                    } label: {
                        HStack(spacing: 5) {
                            LucideIcon(icon: .bellOff, size: .sm)
                                .foregroundStyle(ADI.warn)
                            Text("Muted until \(formatMuteTime(until)) · Unmute")
                                .font(ADI.sans(12, .medium))
                                .foregroundStyle(ADI.ink2)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(ADI.chip, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(ADI.bgSide)
    }

    private func filterPill(target: Filter, title: String, count: Int, dot: Color?) -> some View {
        let selected = filter == target
        return Button {
            filter = target
        } label: {
            HStack(spacing: 6) {
                if let dot {
                    StatusDot(color: dot)
                }
                Text(title)
                    .font(ADI.sans(12.5, selected ? .medium : .regular))
                    .foregroundStyle(selected ? ADI.ink : ADI.ink2)
                if count > 0 {
                    Text("\(count)")
                        .font(ADI.TextStyle.label.monospacedDigit())
                        .foregroundStyle(selected ? ADI.ink2 : ADI.ink3)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(selected ? ADI.bgActive : ADI.chip, in: Capsule())
            .overlay(
                Capsule()
                    .stroke(selected ? ADI.lineStrong : Color.clear, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    private var emptyUnpaired: some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .bell, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text("No nodes yet")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text("Pair a machine on the Fleet tab to see notifications from your agents and chats here.")
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
        }
        .padding(32)
    }

    private var emptyQuiet: some View {
        let waiting = model.nodes.contains { !store.answered.contains($0.petname) && store.failures[$0.petname] == nil }
        return VStack(spacing: 12) {
            if waiting {
                ProgressView().controlSize(.large)
                Text("Checking notifications…")
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink3)
            } else {
                LucideIcon(icon: .bell, size: .xl)
                    .foregroundStyle(ADI.ink3)
                Text(emptyTitle)
                    .font(ADI.TextStyle.section)
                    .foregroundStyle(ADI.ink)
                Text(emptySubtitle)
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink2)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 320)
                if filter == .attention && !store.activeItems.isEmpty {
                    Button("Show all notifications") { filter = .all }
                        .buttonStyle(.adi(.normal, .small))
                        .padding(.top, 4)
                }
            }
        }
        .padding(32)
    }

    private var emptyTitle: String {
        if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "No matching notifications"
        }
        return filter == .attention ? "Nothing needs attention" : "You’re all caught up"
    }

    private var emptySubtitle: String {
        if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "Nothing matches “\(query)”."
        }
        if !store.failures.isEmpty && store.answered.isEmpty {
            return "Your machines could not be reached. The event log on the Fleet tab says why."
        }
        return filter == .attention
            ? "Questions, errors, and unlock requests from your agents will appear here."
            : "Mentions, agent questions, finished runs, and failures across your machines show up here."
    }

    private var list: some View {
        List {
            ForEach(shown) { entry in
                NotificationRowView(
                    entry: entry,
                    showsNode: model.nodes.count > 1,
                    busy: busyIDs.contains(entry.id),
                    onOpen: { open(entry) },
                    onAnswer: { replies in await store.answer(entry, replies: replies) }
                )
                .adiRow()
                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                    Button {
                        perform(entry, action: entry.item.read ? "unread" : "read")
                    } label: {
                        Label {
                            Text(entry.item.read ? "Unread" : "Read")
                        } icon: {
                            LucideIcon(icon: .check)
                        }
                    }
                    .tint(entry.item.read ? ADI.bgActive : ADI.ok)
                }
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) {
                        perform(entry, action: "dismiss")
                    } label: {
                        Label { Text("Dismiss") } icon: { LucideIcon(icon: .x) }
                    }
                    Button {
                        perform(entry, action: "snooze", snoozeMs: 15 * 60 * 1000)
                    } label: {
                        Label { Text("15m") } icon: { LucideIcon(icon: .clock) }
                    }
                    .tint(ADI.bgActive)
                }
                .contextMenu {
                    Button("Open") { open(entry) }
                    Button(entry.item.read ? "Mark unread" : "Mark read") {
                        perform(entry, action: entry.item.read ? "unread" : "read")
                    }
                    Menu("Snooze") {
                        Button("15 minutes") { perform(entry, action: "snooze", snoozeMs: 15 * 60 * 1000) }
                        Button("1 hour") { perform(entry, action: "snooze", snoozeMs: 60 * 60 * 1000) }
                        Button("4 hours") { perform(entry, action: "snooze", snoozeMs: 4 * 60 * 60 * 1000) }
                    }
                    Divider()
                    Button("Dismiss", role: .destructive) {
                        perform(entry, action: "dismiss")
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable { await store.refresh(model.nodes) }
    }

    // MARK: - Actions

    private func open(_ entry: ScopedNotification) {
        let dest = destination(for: entry)
        path.append(dest)
        if !entry.item.read {
            Task { _ = await store.ack(entry, action: "read") }
        }
    }

    private func destination(for entry: ScopedNotification) -> AdiDestination {
        let item = entry.item
        if let agent = item.agent, !agent.isEmpty,
           let runID = item.runID, !runID.isEmpty
        {
            return .chat(ChatRoute(
                node: entry.node,
                agent: agent,
                runID: runID,
                title: entry.cleanConversationTitle ?? item.title
            ))
        }
        if let roomID = item.roomID, !roomID.isEmpty {
            let encoded = roomID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? roomID
            return .app(AppRoute(node: entry.node, service: "app", path: "/chats/custom/\(encoded)"))
        }
        let paired = model.nodes.map(\.petname)
        if let url = URL(string: item.href),
           let resolved = AdiRef.resolveURL(
               url,
               defaultNode: entry.node,
               paired: paired,
               chatLookup: { node, runID in
                   chats.chats.first { $0.node == node && $0.runID == runID }
               }
           )
        {
            return resolved
        }
        let targetPath = item.href.isEmpty ? "/chats" : item.href
        return .app(AppRoute(node: entry.node, service: "app", path: targetPath))
    }

    private func perform(_ entry: ScopedNotification, action: String, snoozeMs: UInt64? = nil) {
        guard !busyIDs.contains(entry.id) else { return }
        busyIDs.insert(entry.id)
        Task {
            defer { busyIDs.remove(entry.id) }
            if let err = await store.ack(entry, action: action, snoozeMs: snoozeMs) {
                failure = err
            }
        }
    }

    private func markAllRead() {
        guard !markingAll else { return }
        markingAll = true
        Task {
            defer { markingAll = false }
            if let err = await store.markAllRead(nodes: model.nodes) {
                failure = err
            }
        }
    }

    private func setMute(_ durationMs: UInt64?) {
        Task {
            if let err = await store.setMuted(durationMs: durationMs, nodes: model.nodes) {
                failure = err
            }
        }
    }

    private func msUntilTomorrowMorning() -> UInt64 {
        let now = Date()
        let cal = Calendar.current
        let tomorrow = cal.date(byAdding: .day, value: 1, to: now) ?? now.addingTimeInterval(86400)
        let morning = cal.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
        let delta = max(3600, morning.timeIntervalSince(now))
        return UInt64(delta * 1000)
    }

    private func formatMuteTime(_ date: Date) -> String {
        let sameDay = Calendar.current.isDateInToday(date)
        let time = date.formatted(date: .omitted, time: .shortened)
        return sameDay ? time : "tomorrow \(time)"
    }
}

// MARK: - Notification Row & Inline Quick Answer

private struct NotificationRowView: View {
    let entry: ScopedNotification
    let showsNode: Bool
    let busy: Bool
    let onOpen: () -> Void
    let onAnswer: ([String]) async -> String?

    private var dotColor: Color {
        if entry.item.read { return ADI.ink3.opacity(0.45) }
        switch entry.item.tier {
        case "error": return ADI.err
        case "blocking": return ADI.warn
        default: return ADI.ok
        }
    }

    private var inlineQuestion: Ask.Question? {
        guard entry.item.kind == "need_answer",
              !entry.item.resolved,
              let ask = entry.item.ask,
              ask.questions.count == 1,
              let q = ask.questions.first,
              !q.multiSelect
        else { return nil }
        return q
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button(action: onOpen) {
                HStack(alignment: .top, spacing: 10) {
                    StatusDot(color: dotColor)
                        .padding(.top, 6)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(entry.item.title)
                                .font(ADI.sans(14.5, entry.item.read ? .regular : .medium))
                                .foregroundStyle(entry.item.read ? ADI.ink2 : ADI.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 6)
                            if busy {
                                ProgressView().controlSize(.mini)
                            } else if entry.item.createdAt > 0 {
                                Text(entry.createdDate, format: .relative(presentation: .named, unitsStyle: .abbreviated))
                                    .font(ADI.TextStyle.label.monospacedDigit())
                                    .foregroundStyle(ADI.ink3)
                                    .layoutPriority(1)
                            }
                        }

                        if !entry.item.body.isEmpty {
                            Text(entry.item.body)
                                .font(ADI.TextStyle.small)
                                .foregroundStyle(ADI.ink2)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }

                        HStack(spacing: 6) {
                            Text(entry.contextSubtitle)
                                .lineLimit(1)
                            if let sender = entry.item.senderLabel,
                               !sender.isEmpty,
                               entry.item.category == "tagged_in_chats"
                            {
                                Text("·")
                                Text(sender)
                                    .lineLimit(1)
                            }
                            if showsNode {
                                Text("·")
                                Text(entry.node)
                                    .lineLimit(1)
                            }
                        }
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if let question = inlineQuestion {
                NotificationQuickAnswerView(
                    question: question,
                    agentName: entry.item.agent ?? "agent",
                    onAnswer: onAnswer
                )
                .padding(.leading, 16)
            }
        }
        .padding(.vertical, 4)
    }
}

private struct NotificationQuickAnswerView: View {
    let question: Ask.Question
    let agentName: String
    let onAnswer: ([String]) async -> String?

    @State private var draft = ""
    @State private var submitting = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !question.options.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(question.options.prefix(4).enumerated()), id: \.offset) { _, option in
                            Button(option.label) {
                                send(option.label)
                            }
                            .buttonStyle(.adi(.normal, .small))
                            .disabled(submitting)
                        }
                    }
                }
            }
            HStack(spacing: 6) {
                TextField("Reply to \(agentName)…", text: $draft)
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: ADI.Radius.md))
                    .overlay(RoundedRectangle(cornerRadius: ADI.Radius.md).stroke(ADI.lineStrong, lineWidth: 1))
                    .disabled(submitting)
                    .onSubmit { send(draft) }
                Button {
                    send(draft)
                } label: {
                    if submitting {
                        ProgressView().controlSize(.mini)
                    } else {
                        LucideIcon(icon: .send, size: .sm, label: "Send reply")
                    }
                }
                .buttonStyle(.adi(.accent, .small))
                .disabled(submitting || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if let error {
                Text(error)
                    .font(ADI.TextStyle.label)
                    .foregroundStyle(ADI.err)
            }
        }
        .padding(.top, 2)
    }

    private func send(_ value: String) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !submitting else { return }
        submitting = true
        error = nil
        Task {
            defer { submitting = false }
            if let err = await onAnswer([trimmed]) {
                error = err
            } else {
                draft = ""
            }
        }
    }
}
