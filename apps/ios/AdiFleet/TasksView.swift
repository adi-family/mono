import SwiftUI

/// One task hydrated with its owning machine and linked chat stats.
struct TaskItem: Identifiable, Hashable {
    let node: String
    let row: TaskDTO
    let chatsCount: Int
    let runningAgents: [String]

    var id: String { "\(node)/\(row.id)" }

    var uiStatus: String {
        if row.status == "archived" { return "archived" }
        if row.status == "done" { return "done" }
        if row.effective == "blocked" { return "blocked" }
        return "open"
    }

    var updatedDate: Date {
        Date(timeIntervalSince1970: Double(row.updatedAt > 0 ? row.updatedAt : row.createdAt))
    }
}

@MainActor
@Observable
final class TaskStore {
    private(set) var items: [TaskItem] = []
    private(set) var failures: [String: String] = [:]
    private(set) var answered: Set<String> = []
    private(set) var loading = false

    /// Multi-machine filter: empty means all paired machines.
    var selectedNodes: Set<String> = []
    /// Status pills: defaults to active work (`open` + `blocked`).
    var selectedStatuses: Set<String> = ["open", "blocked"]
    var selectedProject: String? = nil

    private var byNode: [String: [TaskItem]] = [:]

    var projects: [String] {
        Array(Set(items.compactMap { $0.row.project }.filter { !$0.isEmpty })).sorted()
    }

    func refresh(_ nodes: [Node]) async {
        let known = Set(nodes.map(\.petname))
        for gone in byNode.keys where !known.contains(gone) { byNode[gone] = nil }
        failures = failures.filter { known.contains($0.key) }
        answered.formIntersection(known)
        selectedNodes.formIntersection(known)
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
            let workspace = try await NodeAPI(node: node).tasksWorkspace()
            var counts: [String: Int] = [:]
            var running: [String: [String]] = [:]
            for conv in workspace.taskConversations {
                counts[conv.taskID] = conv.count
                if !conv.runningAgents.isEmpty {
                    running[conv.taskID] = conv.runningAgents
                }
            }
            byNode[node] = workspace.tasks.map { row in
                TaskItem(
                    node: node,
                    row: row,
                    chatsCount: counts[row.id] ?? 0,
                    runningAgents: running[row.id] ?? []
                )
            }
            failures[node] = nil
            answered.insert(node)
            EventLog.shared.succeeded(node, "Tasks")
        } catch {
            failures[node] = error.localizedDescription
            EventLog.shared.failed(node, "Tasks", error.localizedDescription)
        }
        publish()
    }

    private func publish() {
        items = byNode.values.joined().sorted { lhs, rhs in
            let lRun = !lhs.runningAgents.isEmpty
            let rRun = !rhs.runningAgents.isEmpty
            if lRun != rRun { return lRun }
            if lhs.updatedDate != rhs.updatedDate { return lhs.updatedDate > rhs.updatedDate }
            return lhs.row.id < rhs.row.id
        }
    }

    func find(node: String, id: String) -> TaskItem? {
        items.first { $0.node == node && $0.row.id == id }
    }

    func subtasks(of item: TaskItem) -> [TaskItem] {
        items.filter { $0.node == item.node && $0.row.parent == item.row.id }
    }

    @discardableResult
    func mutate(node: String, _ change: (NodeAPI) async throws -> Void) async -> String? {
        do {
            try await change(NodeAPI(node: node))
        } catch {
            return error.localizedDescription
        }
        await refresh(node)
        return nil
    }
}

// MARK: - Tasks List

struct TasksView: View {
    let model: FleetModel
    let chats: ChatStore
    let store: TaskStore
    let knowledge: KnowledgeStore

    @Environment(\.scenePhase) private var scenePhase
    @State private var path = NavigationPath()
    @State private var query = ""
    @State private var creating = false
    @State private var failure: String?

    private let statusChoices: [(key: String, label: String)] = [
        ("open", "Open"),
        ("blocked", "Blocked"),
        ("done", "Done"),
        ("archived", "Archived"),
    ]

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.nodes.isEmpty {
                    emptyUnpaired
                } else if store.items.isEmpty {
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
            .navigationTitle("Tasks")
            .adiInlineTitle()
            .searchable(text: $query, prompt: "Search tasks")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        creating = true
                    } label: {
                        LucideIcon(icon: .plus, label: "New task")
                    }
                    .disabled(model.nodes.isEmpty)
                }
            }
            .adiDestinations(model: model, chats: chats, tasks: store, knowledge: knowledge) {
                path.append($0)
            }
            .sheet(isPresented: $creating) {
                NewTaskSheet(nodes: model.nodes, projects: store.projects) { node, title, details, project, tag, assignee in
                    Task {
                        if let err = await store.mutate(node: node, { api in
                            try await api.createTask(
                                title: title, details: details, project: project, tag: tag, assignee: assignee)
                        }) {
                            failure = err
                        }
                    }
                }
            }
            .alert(
                "Task action failed",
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
                try? await Task.sleep(for: .seconds(12))
            }
        }
    }

    private var statusSummary: String {
        if store.selectedStatuses.count == statusChoices.count { return "All statuses" }
        let ordered = statusChoices.filter { store.selectedStatuses.contains($0.key) }.map(\.label)
        if ordered.count <= 2 { return ordered.joined(separator: ", ") }
        return "\(ordered.count) statuses"
    }

    private var machineSummary: String {
        if store.selectedNodes.isEmpty || store.selectedNodes.count == model.nodes.count {
            return "All machines"
        }
        if store.selectedNodes.count == 1, let only = store.selectedNodes.first {
            return only
        }
        return "\(store.selectedNodes.count) machines"
    }

    private var filterBar: some View {
        HStack(spacing: 8) {
            Menu {
                ForEach(statusChoices, id: \.key) { choice in
                    Toggle(choice.label, isOn: Binding(
                        get: { store.selectedStatuses.contains(choice.key) },
                        set: { on in
                            if on {
                                store.selectedStatuses.insert(choice.key)
                            } else if store.selectedStatuses.count > 1 {
                                store.selectedStatuses.remove(choice.key)
                            }
                        }
                    ))
                }
                Divider()
                Button("Open & blocked") { store.selectedStatuses = ["open", "blocked"] }
                Button("All statuses") { store.selectedStatuses = Set(statusChoices.map(\.key)) }
            } label: {
                filterMenuPill(
                    label: statusSummary,
                    active: store.selectedStatuses != Set(statusChoices.map(\.key))
                )
            }

            if !store.projects.isEmpty {
                Menu {
                    Picker("Project", selection: Binding(
                        get: { store.selectedProject ?? "" },
                        set: { store.selectedProject = $0.isEmpty ? nil : $0 }
                    )) {
                        Text("All projects").tag("")
                        ForEach(store.projects, id: \.self) { project in
                            Text(project).tag(project)
                        }
                    }
                } label: {
                    filterMenuPill(
                        label: store.selectedProject ?? "Project",
                        active: store.selectedProject != nil
                    )
                }
            }

            if model.nodes.count > 1 {
                Menu {
                    Toggle("All machines", isOn: Binding(
                        get: { store.selectedNodes.isEmpty },
                        set: { if $0 { store.selectedNodes.removeAll() } }
                    ))
                    Divider()
                    ForEach(model.nodes) { node in
                        Toggle(node.petname, isOn: Binding(
                            get: { store.selectedNodes.contains(node.petname) },
                            set: { on in
                                if on { store.selectedNodes.insert(node.petname) }
                                else { store.selectedNodes.remove(node.petname) }
                            }
                        ))
                    }
                } label: {
                    filterMenuPill(
                        label: machineSummary,
                        active: !store.selectedNodes.isEmpty
                    )
                }
            }

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(ADI.bgSide)
    }

    private func filterMenuPill(label: String, active: Bool) -> some View {
        HStack(spacing: 4) {
            Text(label)
                .font(ADI.sans(12.5, active ? .medium : .regular))
                .foregroundStyle(active ? ADI.ink : ADI.ink2)
                .lineLimit(1)
            LucideIcon(icon: .chevronDown, size: .sm)
                .foregroundStyle(ADI.ink3)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(active ? ADI.bgActive : ADI.chip, in: Capsule())
        .overlay(Capsule().stroke(active ? ADI.lineStrong : Color.clear, lineWidth: 1))
    }

    private var shown: [TaskItem] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return store.items.filter { item in
            if !store.selectedNodes.isEmpty, !store.selectedNodes.contains(item.node) { return false }
            if !store.selectedStatuses.isEmpty, !store.selectedStatuses.contains(item.uiStatus) { return false }
            if let proj = store.selectedProject, item.row.project != proj { return false }
            guard !needle.isEmpty else { return true }
            return item.row.id.localizedCaseInsensitiveContains(needle)
                || item.row.title.localizedCaseInsensitiveContains(needle)
                || (item.row.details ?? "").localizedCaseInsensitiveContains(needle)
                || (item.row.project ?? "").localizedCaseInsensitiveContains(needle)
                || (item.row.tag ?? "").localizedCaseInsensitiveContains(needle)
                || (item.row.assignee ?? "").localizedCaseInsensitiveContains(needle)
                || item.node.localizedCaseInsensitiveContains(needle)
        }
    }

    private var list: some View {
        List {
            ForEach(shown) { item in
                NavigationLink(value: AdiDestination.task(TaskRoute(node: item.node, taskID: item.row.id))) {
                    TaskRowView(
                        item: item,
                        showsNode: model.nodes.count > 1 && store.selectedNodes.count != 1
                    )
                }
                .adiRow()
                .swipeActions {
                    if item.row.status == "open" {
                        Button("Done") {
                            act(node: item.node) { try await $0.completeTask(id: item.row.id) }
                        }
                        .tint(ADI.ok)
                    } else {
                        Button("Reopen") {
                            act(node: item.node) { try await $0.reopenTask(id: item.row.id) }
                        }
                        .tint(ADI.bgActive)
                    }
                }
                .contextMenu {
                    if item.row.status == "open" {
                        Button("Mark done") {
                            act(node: item.node) { try await $0.completeTask(id: item.row.id) }
                        }
                    } else {
                        Button("Reopen") {
                            act(node: item.node) { try await $0.reopenTask(id: item.row.id) }
                        }
                    }
                    if item.row.status != "archived" {
                        Button("Archive") {
                            act(node: item.node) { try await $0.archiveTask(id: item.row.id) }
                        }
                    }
                    Button("Copy ADI link") {
                        Platform.copy("[[adi:task:\(item.row.id)|\(item.row.title)]]")
                    }
                }
            }
            if shown.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("No tasks match the current filters.")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink2)
                    Button("Show all statuses") {
                        store.selectedStatuses = Set(statusChoices.map(\.key))
                        store.selectedProject = nil
                    }
                    .buttonStyle(.adi(.quiet, .small))
                }
                .adiRow()
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 0, for: .scrollContent)
        .refreshable { await store.refresh(model.nodes) }
    }

    private var emptyUnpaired: some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .listTree, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text("No nodes yet")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text("Pair a machine on the Fleet tab and its tasks show up here.")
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
                Text("Asking your machines for their tasks…")
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink3)
            } else {
                LucideIcon(icon: .listTree, size: .xl)
                    .foregroundStyle(ADI.ink3)
                Text("No tasks yet")
                    .font(ADI.TextStyle.section)
                    .foregroundStyle(ADI.ink)
                if !store.failures.isEmpty {
                    Text("Some machines could not be reached. The event log on the Fleet tab says why.")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink2)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 320)
                } else {
                    Button("New task") { creating = true }
                        .buttonStyle(.adi(.accent))
                        .padding(.top, 8)
                }
            }
        }
        .padding(32)
    }

    private func act(node: String, _ change: @escaping (NodeAPI) async throws -> Void) {
        Task { failure = await store.mutate(node: node, change) }
    }
}

private struct TaskRowView: View {
    let item: TaskItem
    let showsNode: Bool

    /// Only show a status dot when it signals state beyond an ordinary open task.
    private var dotColor: Color? {
        if !item.runningAgents.isEmpty { return ADI.accent }
        if item.row.giveUpReason != nil || item.uiStatus == "blocked" { return ADI.warn }
        if item.uiStatus == "done" { return ADI.ok }
        return nil
    }

    /// Skip repeating the project when the task ID already starts with it (e.g. `NESTJS-BACKEND-2-111`).
    private var distinctProject: String? {
        guard let project = item.row.project, !project.isEmpty else { return nil }
        if item.row.id.lowercased().hasPrefix(project.lowercased() + "-") { return nil }
        return project
    }

    private var metaParts: [String] {
        var parts: [String] = []
        if let project = distinctProject { parts.append(project) }
        if let assignee = item.row.assignee, !assignee.isEmpty { parts.append(assignee) }
        if item.row.childrenTotal > 0 {
            let done = item.row.childrenTotal - item.row.childrenOpen
            parts.append("\(done)/\(item.row.childrenTotal) sub")
        }
        if item.chatsCount > 0 {
            parts.append("\(item.chatsCount) chat\(item.chatsCount == 1 ? "" : "s")")
        }
        if showsNode { parts.append(item.node) }
        return parts
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let dotColor {
                    StatusDot(color: dotColor)
                }
                Text(item.row.title)
                    .font(ADI.sans(15, .medium))
                    .foregroundStyle(item.uiStatus == "done" || item.uiStatus == "archived" ? ADI.ink2 : ADI.ink)
                    .lineLimit(2)
            }

            HStack(spacing: 5) {
                if !item.runningAgents.isEmpty {
                    Text(item.runningAgents.joined(separator: ", "))
                        .font(ADI.sans(12, .medium))
                        .foregroundStyle(ADI.ink2)
                    Text("·")
                }
                Text(item.row.id)
                    .font(ADI.mono(11.5))
                    .foregroundStyle(ADI.ink3)
                    .lineLimit(1)
                if !metaParts.isEmpty {
                    Text("·")
                    Text(metaParts.joined(separator: " · "))
                        .lineLimit(1)
                }
                Text("·")
                Text(item.updatedDate, format: .relative(presentation: .named, unitsStyle: .abbreviated))
                    .monospacedDigit()
                    .layoutPriority(1)
            }
            .font(ADI.TextStyle.label)
            .foregroundStyle(ADI.ink3)
            .lineLimit(1)
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Task Detail

struct TaskDetailView: View {
    let route: TaskRoute
    let model: FleetModel
    let chats: ChatStore
    let store: TaskStore
    let navigate: (AdiDestination) -> Void

    @State private var fullTask: TaskDTO?
    @State private var detail: TaskDetailDTO?
    @State private var loading = true
    @State private var commentText = ""
    @State private var sendingComment = false
    @State private var failure: String?

    private var item: TaskItem? {
        if let cached = store.find(node: route.node, id: route.taskID) {
            if let fullTask {
                return TaskItem(
                    node: cached.node,
                    row: fullTask,
                    chatsCount: cached.chatsCount,
                    runningAgents: cached.runningAgents
                )
            }
            return cached
        }
        return fullTask.map { TaskItem(node: route.node, row: $0, chatsCount: 0, runningAgents: []) }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if let item {
                    header(item)
                    actions(item)
                    if let reason = item.row.giveUpReason, !reason.isEmpty {
                        Note(icon: .triangleAlert, text: "Gave up: \(reason)")
                    }
                    if let details = item.row.details, !details.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Hairline()
                        MarkdownView(text: details).equatable()
                    }
                    let subs = store.subtasks(of: item)
                    if !subs.isEmpty {
                        Hairline()
                        subtasksSection(subs)
                    }
                } else if loading {
                    ProgressView().controlSize(.large).frame(maxWidth: .infinity).padding(.top, 40)
                } else {
                    Note(icon: .triangleAlert, text: "Task \(route.taskID) was not found on \(route.node).")
                }

                if let detail {
                    if !detail.conversations.isEmpty {
                        Hairline()
                        conversationsSection(detail.conversations)
                    }
                    Hairline()
                    commentsSection(detail.comments)
                }

                if let failure {
                    Note(icon: .triangleAlert, text: failure)
                }
            }
            .padding(16)
            .frame(maxWidth: 740, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(ADI.bg)
        .adiHideTabBar()
        .navigationTitle(route.taskID)
        .adiInlineTitle()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button("Copy ADI link") {
                        let label = item?.row.title ?? route.taskID
                        Platform.copy("[[adi:task:\(route.taskID)|\(label)]]")
                    }
                    Button("Open in control panel") {
                        let encoded = route.taskID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? route.taskID
                        navigate(.app(AppRoute(node: route.node, service: "app", path: "/tasks/\(encoded)")))
                    }
                } label: {
                    LucideIcon(icon: .ellipsis, label: "More")
                }
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            let paired = model.nodes.map(\.petname)
            guard let target = AdiRef.resolveURL(
                url,
                defaultNode: route.node,
                paired: paired,
                chatLookup: { node, runID in chats.findChat(node: node, runID: runID) }
            ) else { return .systemAction }
            navigate(target)
            return .handled
        })
        .task(id: route) { await load() }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            let loaded = try await NodeAPI(node: route.node).taskWithDetail(id: route.taskID)
            fullTask = loaded.task
            detail = loaded.taskDetail
            failure = nil
        } catch {
            failure = error.localizedDescription
        }
    }

    private func header(_ item: TaskItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(item.row.id)
                    .font(ADI.TextStyle.mono)
                    .foregroundStyle(ADI.code)
                Chip(text: item.uiStatus)
                if let project = item.row.project, !project.isEmpty {
                    Chip(text: project)
                }
                if let tag = item.row.tag, !tag.isEmpty {
                    Chip(text: tag)
                }
            }
            Text(item.row.title)
                .font(ADI.TextStyle.title)
                .foregroundStyle(ADI.ink)
                .textSelection(.enabled)
            HStack(spacing: 10) {
                if let assignee = item.row.assignee, !assignee.isEmpty {
                    Text("Assignee: \(assignee)")
                }
                Text(route.node)
                Text(item.updatedDate, format: .relative(presentation: .named, unitsStyle: .abbreviated))
                    .monospacedDigit()
            }
            .font(ADI.TextStyle.label)
            .foregroundStyle(ADI.ink3)
            if let cwd = item.row.cwd, !cwd.isEmpty {
                Text(cwd)
                    .font(ADI.mono(12))
                    .foregroundStyle(ADI.ink3)
                    .textSelection(.enabled)
            }
        }
    }

    private func actions(_ item: TaskItem) -> some View {
        HStack(spacing: 8) {
            if item.row.status == "open" {
                Button("Mark done") {
                    Task {
                        failure = await store.mutate(node: route.node) { try await $0.completeTask(id: route.taskID) }
                        if failure == nil { await load() }
                    }
                }
                .buttonStyle(.adi(.strong, .small))
            } else {
                Button("Reopen") {
                    Task {
                        failure = await store.mutate(node: route.node) { try await $0.reopenTask(id: route.taskID) }
                        if failure == nil { await load() }
                    }
                }
                .buttonStyle(.adi(.normal, .small))
            }
            if item.row.status != "archived" {
                Button("Archive") {
                    Task {
                        failure = await store.mutate(node: route.node) { try await $0.archiveTask(id: route.taskID) }
                        if failure == nil { await load() }
                    }
                }
                .buttonStyle(.adi(.quiet, .small))
            }
        }
    }

    private func subtasksSection(_ subs: [TaskItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Subtasks (\(subs.count))")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            ForEach(subs) { sub in
                Button {
                    navigate(.task(TaskRoute(node: sub.node, taskID: sub.row.id)))
                } label: {
                    HStack(spacing: 8) {
                        StatusDot(color: sub.uiStatus == "done" ? ADI.ok : ADI.ink3)
                        Text(sub.row.id)
                            .font(ADI.mono(12))
                            .foregroundStyle(ADI.ink3)
                        Text(sub.row.title)
                            .font(ADI.TextStyle.row)
                            .foregroundStyle(ADI.ink)
                            .lineLimit(1)
                        Spacer()
                        LucideIcon(icon: .chevronRight, size: .sm)
                            .foregroundStyle(ADI.ink3)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func conversationsSection(_ convs: [TaskConversationDTO]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Linked chats (\(convs.count))")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            ForEach(convs) { conv in
                Button {
                    let cleanTitle = AdiRef.cleanPlainText(conv.title.isEmpty ? conv.agent : conv.title)
                    navigate(.chat(ChatRoute(
                        node: route.node, agent: conv.agent, runID: conv.runID, title: cleanTitle)))
                } label: {
                    HStack(spacing: 8) {
                        if conv.running { StatusDot(color: ADI.accent) }
                        LucideIcon(icon: .messageSquare, size: .sm)
                            .foregroundStyle(ADI.ink3)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(AdiRef.cleanPlainText(conv.title.isEmpty ? conv.runID : conv.title))
                                .font(ADI.TextStyle.row)
                                .foregroundStyle(ADI.ink)
                                .lineLimit(1)
                            Text("\(conv.agent) · \(conv.turnCount) turns")
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                        }
                        Spacer()
                        LucideIcon(icon: .chevronRight, size: .sm)
                            .foregroundStyle(ADI.ink3)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func commentsSection(_ comments: [TaskCommentDTO]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Comments (\(comments.count))")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            ForEach(comments) { comment in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(comment.author ?? "Unknown")
                            .font(ADI.sans(12.5, .medium))
                            .foregroundStyle(ADI.ink2)
                        Text(Date(timeIntervalSince1970: Double(comment.createdAt)),
                             format: .relative(presentation: .named, unitsStyle: .abbreviated))
                            .font(ADI.TextStyle.label.monospacedDigit())
                            .foregroundStyle(ADI.ink3)
                    }
                    MarkdownView(text: comment.body).equatable()
                }
                .padding(.vertical, 4)
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextField("Add a comment…", text: $commentText, axis: .vertical)
                    .lineLimit(1...4)
                    .font(ADI.TextStyle.ui)
                    .foregroundStyle(ADI.ink)
                    .adiField()
                Button {
                    let body = commentText.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !body.isEmpty, !sendingComment else { return }
                    sendingComment = true
                    commentText = ""
                    Task {
                        defer { sendingComment = false }
                        do {
                            try await NodeAPI(node: route.node).addTaskComment(id: route.taskID, body: body)
                            await load()
                        } catch {
                            commentText = body
                            failure = error.localizedDescription
                        }
                    }
                } label: {
                    LucideIcon(icon: .arrowUp, label: "Post comment")
                        .foregroundStyle(ADI.onAccent)
                        .frame(width: 32, height: 32)
                        .background(ADI.accent, in: RoundedRectangle(cornerRadius: ADI.Radius.md))
                }
                .buttonStyle(.plain)
                .disabled(commentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sendingComment)
            }
        }
    }
}

private struct NewTaskSheet: View {
    let nodes: [Node]
    let projects: [String]
    let onCreate: (String, String, String?, String?, String?, String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var selectedNode: String
    @State private var title = ""
    @State private var details = ""
    @State private var project = ""
    @State private var tag = ""
    @State private var assignee = ""

    init(
        nodes: [Node],
        projects: [String],
        onCreate: @escaping (String, String, String?, String?, String?, String?) -> Void
    ) {
        self.nodes = nodes
        self.projects = projects
        self.onCreate = onCreate
        _selectedNode = State(initialValue: nodes.first?.petname ?? "")
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if nodes.count > 1 {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Machine")
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                            Picker("Machine", selection: $selectedNode) {
                                ForEach(nodes) { Text($0.petname).tag($0.petname) }
                            }
                            .pickerStyle(.segmented)
                        }
                    }
                    field("Title", placeholder: "What needs to be done", text: $title)
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Details")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        TextEditor(text: $details)
                            .font(ADI.TextStyle.ui)
                            .foregroundStyle(ADI.ink)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 100)
                            .adiField()
                    }
                    field("Project (optional)", placeholder: projects.first ?? "adi", text: $project, mono: true)
                    field("Assignee (optional)", placeholder: "agent name", text: $assignee, mono: true)
                    field("Tag (optional)", placeholder: "mobile, bug", text: $tag, mono: true)
                }
                .padding(20)
            }
            .background(ADI.bg)
            .navigationTitle("New task")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") {
                        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !cleanTitle.isEmpty, !selectedNode.isEmpty else { return }
                        onCreate(
                            selectedNode,
                            cleanTitle,
                            details.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : details,
                            project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : project.trimmingCharacters(in: .whitespacesAndNewlines),
                            tag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : tag.trimmingCharacters(in: .whitespacesAndNewlines),
                            assignee.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : assignee.trimmingCharacters(in: .whitespacesAndNewlines)
                        )
                        dismiss()
                    }
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 460, minHeight: 460)
        #endif
    }

    private func field(_ label: String, placeholder: String, text: Binding<String>, mono: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            TextField(placeholder, text: text)
                .font(mono ? ADI.TextStyle.mono : ADI.TextStyle.ui)
                .foregroundStyle(mono ? ADI.code : ADI.ink)
                .adiNoAutocap()
                .autocorrectionDisabled(mono)
                .adiField()
        }
    }
}
