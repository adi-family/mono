import SwiftUI

struct ScopedKnowledgeBase: Identifiable, Hashable {
    let node: String
    let base: KnowledgeBaseDTO
    var id: String { "\(node)/\(base.id)" }
}

struct ScopedKnowledgeHit: Identifiable, Hashable {
    let node: String
    let hit: KnowledgeHitDTO
    var id: String { "\(node)/\(hit.base)/\(hit.id)/\(hit.chunk)" }
}

@MainActor
@Observable
final class KnowledgeStore {
    private(set) var bases: [ScopedKnowledgeBase] = []
    private(set) var failures: [String: String] = [:]
    private(set) var answered: Set<String> = []
    private(set) var searchHits: [ScopedKnowledgeHit] = []
    private(set) var searching = false

    /// Multi-machine filter: empty means all paired machines.
    var selectedNodes: Set<String> = []
    /// Scope filter (`all`, `global`, `project`, `agent`).
    var selectedLevel: String = "all"
    /// Toggle between semantic vector search and exact text search.
    var textSearchOnly = false

    private var byNode: [String: [ScopedKnowledgeBase]] = [:]

    func refresh(_ nodes: [Node]) async {
        let known = Set(nodes.map(\.petname))
        for gone in byNode.keys where !known.contains(gone) { byNode[gone] = nil }
        failures = failures.filter { known.contains($0.key) }
        answered.formIntersection(known)
        selectedNodes.formIntersection(known)

        await withTaskGroup(of: Void.self) { group in
            for node in nodes {
                group.addTask { @MainActor in await self.refresh(node.petname) }
            }
        }
        publish()
    }

    func refresh(_ node: String) async {
        do {
            let state = try await NodeAPI(node: node).knowledgeBases()
            byNode[node] = state.bases.map { ScopedKnowledgeBase(node: node, base: $0) }
            failures[node] = nil
            answered.insert(node)
            EventLog.shared.succeeded(node, "Knowledge")
        } catch {
            failures[node] = error.localizedDescription
            EventLog.shared.failed(node, "Knowledge", error.localizedDescription)
        }
        publish()
    }

    func search(_ query: String, nodes: [Node]) async {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else {
            searchHits = []
            searching = false
            return
        }
        searching = true
        defer { searching = false }

        let targetNodes = selectedNodes.isEmpty
            ? nodes
            : nodes.filter { selectedNodes.contains($0.petname) }
        let useText = textSearchOnly
        var collected: [ScopedKnowledgeHit] = []
        await withTaskGroup(of: [ScopedKnowledgeHit].self) { group in
            for node in targetNodes {
                let petname = node.petname
                group.addTask {
                    guard let res = try? await NodeAPI(node: petname).searchKnowledge(
                        query: needle, text: useText, limit: 30)
                    else { return [] }
                    return res.hits.map { ScopedKnowledgeHit(node: petname, hit: $0) }
                }
            }
            for await batch in group {
                collected.append(contentsOf: batch)
            }
        }
        searchHits = collected.sorted { $0.hit.score > $1.hit.score }
    }

    private func publish() {
        bases = byNode.values.joined().sorted { lhs, rhs in
            if lhs.base.level != rhs.base.level {
                return levelOrder(lhs.base.level) < levelOrder(rhs.base.level)
            }
            if lhs.base.notes != rhs.base.notes { return lhs.base.notes > rhs.base.notes }
            return lhs.base.id.localizedStandardCompare(rhs.base.id) == .orderedAscending
        }
    }

    private func levelOrder(_ level: String) -> Int {
        switch level {
        case "global": 0
        case "project": 1
        case "agent": 2
        default: 3
        }
    }
}

// MARK: - Knowledge List

struct KnowledgeView: View {
    let model: FleetModel
    let chats: ChatStore
    let tasks: TaskStore
    let store: KnowledgeStore

    @State private var path = NavigationPath()
    @State private var query = ""

    private let levels: [(id: String, label: String)] = [
        ("all", "All"),
        ("global", "Global"),
        ("project", "Projects"),
        ("agent", "Agents"),
    ]

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.nodes.isEmpty {
                    emptyUnpaired
                } else if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                    searchResultsList
                } else if store.bases.isEmpty {
                    emptyQuiet
                } else {
                    basesList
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
            .navigationTitle("Knowledge")
            .adiInlineTitle()
            .searchable(text: $query, prompt: "Search knowledge")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task { await store.refresh(model.nodes) }
                    } label: {
                        LucideIcon(icon: .refreshCw, label: "Refresh knowledge")
                    }
                    .disabled(model.nodes.isEmpty)
                }
            }
            .adiDestinations(model: model, chats: chats, tasks: tasks, knowledge: store) {
                path.append($0)
            }
        }
        .task(id: model.nodes.map(\.petname)) {
            guard !model.nodes.isEmpty else { return }
            await store.refresh(model.nodes)
        }
        .task(id: SearchKey(query: query, textOnly: store.textSearchOnly, nodes: store.selectedNodes)) {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                await store.search("", nodes: [])
                return
            }
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            await store.search(trimmed, nodes: model.nodes)
        }
    }

    private struct SearchKey: Equatable {
        let query: String
        let textOnly: Bool
        let nodes: Set<String>
    }

    private var scopeLabel: String {
        levels.first(where: { $0.id == store.selectedLevel })?.label ?? "All"
    }

    private var machineLabel: String {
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
                Picker("Scope", selection: Binding(
                    get: { store.selectedLevel },
                    set: { store.selectedLevel = $0 }
                )) {
                    ForEach(levels, id: \.id) { level in
                        Text(level.label).tag(level.id)
                    }
                }
            } label: {
                filterPill(label: store.selectedLevel == "all" ? "Scope" : scopeLabel, active: store.selectedLevel != "all")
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
                    filterPill(label: machineLabel, active: !store.selectedNodes.isEmpty)
                }
            }

            if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                Button {
                    store.textSearchOnly.toggle()
                } label: {
                    Text(store.textSearchOnly ? "Exact text" : "Semantic")
                        .font(ADI.sans(12.5, .medium))
                        .foregroundStyle(ADI.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(ADI.bgRaise, in: Capsule())
                        .overlay(Capsule().stroke(ADI.lineStrong, lineWidth: 1))
                }
                .buttonStyle(.plain)
            }

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(ADI.bgSide)
    }

    private func filterPill(label: String, active: Bool) -> some View {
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

    private var filteredBases: [ScopedKnowledgeBase] {
        store.bases.filter { entry in
            if !store.selectedNodes.isEmpty, !store.selectedNodes.contains(entry.node) { return false }
            if store.selectedLevel != "all", entry.base.level != store.selectedLevel { return false }
            return true
        }
    }

    private var basesList: some View {
        List {
            ForEach(filteredBases) { entry in
                NavigationLink(value: AdiDestination.knowledge(
                    KnowledgeRoute(node: entry.node, base: entry.base.id, noteID: nil))
                ) {
                    HStack(alignment: .top, spacing: 10) {
                        LucideIcon(icon: entry.base.memory ? .brain : .bookOpen)
                            .foregroundStyle(ADI.ink2)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(entry.base.id)
                                    .font(ADI.sans(14.5, .medium))
                                    .foregroundStyle(ADI.ink)
                                    .lineLimit(1)
                                Spacer(minLength: 6)
                                Text("\(entry.base.notes)")
                                    .font(ADI.TextStyle.label.monospacedDigit())
                                    .foregroundStyle(ADI.ink3)
                            }
                            if let desc = entry.base.description, !desc.isEmpty {
                                Text(desc)
                                    .font(ADI.TextStyle.small)
                                    .foregroundStyle(ADI.ink2)
                                    .lineLimit(2)
                            }
                            HStack(spacing: 6) {
                                Text(entry.base.level)
                                if model.nodes.count > 1 {
                                    Text("·")
                                    Text(entry.node)
                                }
                                if entry.base.stale > 0 {
                                    Text("·")
                                    Text("\(entry.base.stale) stale")
                                        .foregroundStyle(ADI.warn)
                                }
                            }
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .adiRow()
                .contextMenu {
                    Button("Copy ADI link") {
                        Platform.copy("[[adi:knowledge:\(entry.base.id)]]")
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 0, for: .scrollContent)
        .refreshable { await store.refresh(model.nodes) }
    }

    private var searchResultsList: some View {
        List {
            if store.searching, store.searchHits.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Searching knowledge…")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink3)
                }
                .adiRow()
            } else if store.searchHits.isEmpty {
                Text("No notes match “\(query)”.")
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink2)
                    .adiRow()
            } else {
                ForEach(store.searchHits) { entry in
                    NavigationLink(value: AdiDestination.knowledge(
                        KnowledgeRoute(node: entry.node, base: entry.hit.base, noteID: entry.hit.id))
                    ) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Text(entry.hit.title)
                                    .font(ADI.sans(14.5, .medium))
                                    .foregroundStyle(ADI.ink)
                                    .lineLimit(1)
                                Spacer(minLength: 6)
                                if entry.hit.score > 0 {
                                    Text(String(format: "%.2f", entry.hit.score))
                                        .font(ADI.mono(11.5))
                                        .foregroundStyle(ADI.ink3)
                                }
                            }
                            if !entry.hit.body.isEmpty {
                                Text(entry.hit.body.replacingOccurrences(of: "\n", with: " "))
                                    .font(ADI.TextStyle.small)
                                    .foregroundStyle(ADI.ink2)
                                    .lineLimit(2)
                            }
                            HStack(spacing: 6) {
                                Text(entry.hit.base)
                                    .font(ADI.mono(11.5))
                                if model.nodes.count > 1 {
                                    Text("·")
                                    Text(entry.node)
                                }
                            }
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        }
                        .padding(.vertical, 4)
                    }
                    .adiRow()
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 0, for: .scrollContent)
    }

    private var emptyUnpaired: some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .bookOpen, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text("No nodes yet")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text("Pair a machine on the Fleet tab to browse and search its knowledge bases.")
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
                Text("Loading knowledge bases…")
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink3)
            } else {
                LucideIcon(icon: .bookOpen, size: .xl)
                    .foregroundStyle(ADI.ink3)
                Text("No knowledge bases yet")
                    .font(ADI.TextStyle.section)
                    .foregroundStyle(ADI.ink)
            }
        }
        .padding(32)
    }
}

// MARK: - Knowledge Base Notes List

struct KnowledgeBaseView: View {
    let route: KnowledgeRoute
    let model: FleetModel
    let chats: ChatStore
    let navigate: (AdiDestination) -> Void

    @State private var notes: [KnowledgeNoteDTO] = []
    @State private var loading = true
    @State private var query = ""
    @State private var adding = false
    @State private var failure: String?

    var body: some View {
        Group {
            if loading, notes.isEmpty {
                ProgressView().controlSize(.large)
            } else if let failure, notes.isEmpty {
                Note(icon: .triangleAlert, text: failure).padding(20)
            } else if shown.isEmpty {
                VStack(spacing: 12) {
                    LucideIcon(icon: .bookOpen, size: .xl).foregroundStyle(ADI.ink3)
                    Text(query.isEmpty ? "No notes in this base" : "No matching notes")
                        .font(ADI.TextStyle.section)
                        .foregroundStyle(ADI.ink)
                    if query.isEmpty {
                        Button("New note") { adding = true }
                            .buttonStyle(.adi(.accent))
                    }
                }
                .padding(32)
            } else {
                List {
                    ForEach(shown) { note in
                        Button {
                            navigate(.knowledge(KnowledgeRoute(node: route.node, base: route.base, noteID: note.id)))
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(note.title)
                                    .font(ADI.sans(14.5, .medium))
                                    .foregroundStyle(ADI.ink)
                                    .lineLimit(2)
                                if !note.body.isEmpty {
                                    Text(note.body.replacingOccurrences(of: "\n", with: " "))
                                        .font(ADI.TextStyle.small)
                                        .foregroundStyle(ADI.ink2)
                                        .lineLimit(2)
                                }
                                HStack(spacing: 6) {
                                    Text(note.id)
                                        .font(ADI.mono(11.5))
                                    if !note.tags.isEmpty {
                                        Text("·")
                                        Text(note.tags.prefix(3).joined(separator: ", "))
                                    }
                                    Spacer(minLength: 4)
                                    Text(Date(timeIntervalSince1970: Double(note.updatedAt > 0 ? note.updatedAt : note.createdAt)),
                                         format: .relative(presentation: .named, unitsStyle: .abbreviated))
                                        .monospacedDigit()
                                }
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                                .lineLimit(1)
                            }
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .adiRow()
                        .swipeActions {
                            Button("Delete", role: .destructive) {
                                Task { await remove(note) }
                            }
                        }
                        .contextMenu {
                            Button("Copy ADI link") {
                                Platform.copy("[[adi:knowledge:\(route.base)/\(note.id)|\(note.title)]]")
                            }
                            Button("Delete", role: .destructive) {
                                Task { await remove(note) }
                            }
                        }
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .searchable(text: $query, prompt: "Filter notes")
                .refreshable { await load() }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ADI.bg)
        .adiHideTabBar()
        .navigationTitle(route.base)
        .adiInlineTitle()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    adding = true
                } label: {
                    LucideIcon(icon: .plus, label: "New note")
                }
            }
        }
        .sheet(isPresented: $adding) {
            NoteEditorSheet(title: "", bodyText: "", tagsText: "", heading: "New note") { title, body, tags in
                Task {
                    do {
                        _ = try await NodeAPI(node: route.node).addKnowledgeNote(
                            base: route.base, title: title, body: body, tags: tags)
                        await load()
                    } catch {
                        failure = error.localizedDescription
                    }
                }
            }
        }
        .task(id: route) { await load() }
    }

    private var shown: [KnowledgeNoteDTO] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return notes }
        return notes.filter {
            $0.title.localizedCaseInsensitiveContains(needle)
                || $0.body.localizedCaseInsensitiveContains(needle)
                || $0.id.localizedCaseInsensitiveContains(needle)
                || $0.tags.contains { $0.localizedCaseInsensitiveContains(needle) }
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            notes = try await NodeAPI(node: route.node).knowledgeNotes(base: route.base)
            failure = nil
        } catch {
            failure = error.localizedDescription
        }
    }

    private func remove(_ note: KnowledgeNoteDTO) async {
        do {
            try await NodeAPI(node: route.node).removeKnowledgeNote(base: route.base, id: note.id)
            await load()
        } catch {
            failure = error.localizedDescription
        }
    }
}

// MARK: - Single Knowledge Note

struct KnowledgeNoteView: View {
    let route: KnowledgeRoute
    let model: FleetModel
    let chats: ChatStore
    let navigate: (AdiDestination) -> Void

    @State private var note: KnowledgeNoteDTO?
    @State private var loading = true
    @State private var editing = false
    @State private var failure: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let note {
                    Text(note.title)
                        .font(ADI.TextStyle.title)
                        .foregroundStyle(ADI.ink)
                        .textSelection(.enabled)
                    HStack(spacing: 8) {
                        Text(note.base)
                            .font(ADI.mono(12))
                            .foregroundStyle(ADI.ink3)
                        Text("·")
                            .foregroundStyle(ADI.ink3)
                        Text(note.id)
                            .font(ADI.mono(12))
                            .foregroundStyle(ADI.ink3)
                    }
                    if !note.tags.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(note.tags, id: \.self) { Chip(text: $0) }
                        }
                    }
                    if let source = note.source, !source.isEmpty {
                        Text("Source: \(source)")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                            .textSelection(.enabled)
                    }
                    Hairline()
                    MarkdownView(text: note.body).equatable()
                } else if loading {
                    ProgressView().controlSize(.large).frame(maxWidth: .infinity).padding(.top, 40)
                } else if let failure {
                    Note(icon: .triangleAlert, text: failure)
                }
            }
            .padding(16)
            .frame(maxWidth: 740, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(ADI.bg)
        .adiHideTabBar()
        .navigationTitle(note?.title ?? route.noteID ?? route.base)
        .adiInlineTitle()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    if let note {
                        Button("Edit note…") { editing = true }
                        Button("Copy ADI link") {
                            Platform.copy("[[adi:knowledge:\(note.base)/\(note.id)|\(note.title)]]")
                        }
                        Button("Copy markdown") {
                            Platform.copy("# \(note.title)\n\n\(note.body)")
                        }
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
        .sheet(isPresented: $editing) {
            if let note {
                NoteEditorSheet(
                    title: note.title,
                    bodyText: note.body,
                    tagsText: note.tags.joined(separator: ", "),
                    heading: "Edit note"
                ) { title, body, tags in
                    Task {
                        do {
                            self.note = try await NodeAPI(node: route.node).editKnowledgeNote(
                                base: note.base, id: note.id, title: title, body: body, tags: tags)
                        } catch {
                            failure = error.localizedDescription
                        }
                    }
                }
            }
        }
        .task(id: route) { await load() }
    }

    private func load() async {
        guard let noteID = route.noteID else { return }
        loading = true
        defer { loading = false }
        do {
            note = try await NodeAPI(node: route.node).knowledgeNote(base: route.base, id: noteID)
            failure = nil
        } catch {
            failure = error.localizedDescription
        }
    }
}

private struct NoteEditorSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State var title: String
    @State var bodyText: String
    @State var tagsText: String
    let heading: String
    let onSave: (String, String, [String]) -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Title")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        TextField("Note title", text: $title)
                            .font(ADI.TextStyle.ui)
                            .foregroundStyle(ADI.ink)
                            .adiField()
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Body (Markdown)")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        TextEditor(text: $bodyText)
                            .font(ADI.TextStyle.ui)
                            .foregroundStyle(ADI.ink)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 200)
                            .adiField()
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Tags (comma-separated)")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        TextField("architecture, decision", text: $tagsText)
                            .font(ADI.TextStyle.mono)
                            .foregroundStyle(ADI.code)
                            .adiNoAutocap()
                            .autocorrectionDisabled()
                            .adiField()
                    }
                }
                .padding(20)
            }
            .background(ADI.bg)
            .navigationTitle(heading)
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !cleanTitle.isEmpty else { return }
                        let tags = tagsText
                            .split(separator: ",")
                            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                            .filter { !$0.isEmpty }
                        onSave(cleanTitle, bodyText, tags)
                        dismiss()
                    }
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 500, minHeight: 460)
        #endif
    }
}
