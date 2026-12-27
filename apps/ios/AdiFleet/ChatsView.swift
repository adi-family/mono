import SwiftUI

/// Where a tap on a chat goes. `runID == nil` is a chat that has not been started yet.
struct ChatRoute: Hashable {
    let node: String
    let agent: String
    let runID: String?
    let title: String
}

/// Every conversation on every paired machine, newest first.
///
/// One list on the page surface (§2.5). A row is a chat's title over one dim line — the agent,
/// the machine when there is more than one, and when it last moved. A 6px dot before the title
/// says what it is doing, and the list is ordered by that before it is ordered by time.
struct ChatsView: View {
    let model: FleetModel
    let store: ChatStore
    let tasks: TaskStore
    let knowledge: KnowledgeStore
    /// The agent picker. Owned by the root, because the apps screen can ask for a new chat too.
    @Binding var starting: Bool

    @Environment(\.scenePhase) private var scenePhase
    @State private var path = NavigationPath()
    @State private var pairing = false
    @State private var query = ""
    @State private var renaming: Chat?
    @State private var title = ""
    @State private var failure: String?
    @State private var showingAwaits = false
    @State private var editingFolder: ChatFolder?
    @State private var creatingFolder = false

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.nodes.isEmpty {
                    unpaired
                } else if store.chats.isEmpty
                    && store.sidebarAgents.isEmpty
                    && store.agents.isEmpty
                    && store.rooms.isEmpty
                    && store.featuredUsers.isEmpty
                {
                    quiet
                } else {
                    list
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .safeAreaInset(edge: .top, spacing: 0) {
                if !model.nodes.isEmpty {
                    VStack(spacing: 0) {
                        folderBar
                        Hairline()
                    }
                }
            }
            .background(ADI.bg)
            .navigationTitle("Chats")
            .adiInlineTitle()
            .searchable(text: $query, prompt: "Search chats & agents")
            .adiDestinations(model: model, chats: store, tasks: tasks, knowledge: knowledge) {
                path.append($0)
            }
            .sheet(isPresented: $pairing) { PairView(model: model) }
            .sheet(isPresented: $starting) {
                NewChatView(store: store, nodes: model.nodes) { agent in
                    starting = false
                    path.append(AdiDestination.chat(ChatRoute(
                        node: agent.node, agent: agent.name, runID: nil, title: agent.name)))
                }
            }
            .sheet(isPresented: $showingAwaits) {
                AwaitsView(model: model, store: store, tasks: tasks, knowledge: knowledge)
                    #if os(macOS)
                    .frame(minWidth: 560, minHeight: 460)
                    #endif
            }
            .sheet(isPresented: $creatingFolder) {
                ChatFolderEditorSheet(
                    existing: nil,
                    store: store,
                    nodes: model.nodes
                ) { folder in
                    Task { await store.saveFolder(folder, nodes: model.nodes) }
                }
            }
            .sheet(item: $editingFolder) { folder in
                ChatFolderEditorSheet(
                    existing: folder,
                    store: store,
                    nodes: model.nodes,
                    onDelete: {
                        Task { await store.deleteFolder(folder.id, nodes: model.nodes) }
                    }
                ) { updated in
                    Task { await store.saveFolder(updated, nodes: model.nodes) }
                }
            }
            .alert("Rename chat", isPresented: .init(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
                TextField("Title", text: $title)
                Button("Rename") {
                    guard let chat = renaming else { return }
                    act(on: chat) { try await $0.rename(agent: chat.agent, run: chat.runID, title: title) }
                }
                Button("Cancel", role: .cancel) {}
            }
            .alert(
                "Something went wrong",
                isPresented: .init(get: { failure != nil }, set: { if !$0 { failure = nil } })
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(failure ?? "")
            }
        }
        // Re-read every five seconds while this list is what is on screen — the pace the panel's
        // own web client keeps. Pushing a chat or leaving the app restarts the task, which is what
        // stops it: an open chat polls for itself, and a backgrounded app polls for nobody.
        .task(id: Watch(nodes: model.nodes.map(\.petname), front: path.isEmpty && scenePhase == .active)) {
            guard path.isEmpty, scenePhase == .active else { return }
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

    /// Nothing paired: the same sentence the fleet opens on, because it is the same fact.
    private var unpaired: some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .network, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text("No nodes yet")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text("Pair a machine and the chats with its agents show up here — reached by key over the mesh, with no port open on either side.")
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
            Button("Pair a node") { pairing = true }
                .buttonStyle(.adi(.accent))
                .disabled(!model.ready)
                .padding(.top, 8)
        }
        .padding(32)
    }

    /// Paired, and nothing to list: still asking, refused, or genuinely empty — three different
    /// sentences, because they call for three different things from the reader.
    private var quiet: some View {
        let waiting = model.nodes.contains { !store.answered.contains($0.petname) && store.failures[$0.petname] == nil }
        return VStack(spacing: 12) {
            if waiting {
                ProgressView().controlSize(.large)
                Text("Asking your machines for their chats…")
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink3)
            } else {
                LucideIcon(icon: .messageSquare, size: .xl)
                    .foregroundStyle(ADI.ink3)
                Text("No chats yet")
                    .font(ADI.TextStyle.section)
                    .foregroundStyle(ADI.ink)
                if !store.failures.isEmpty {
                    Text("Some machines could not be reached. The event log on the Fleet tab says why.")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink2)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 320)
                }
                if store.failures.isEmpty {
                    Button("New chat") { starting = true }
                        .buttonStyle(.adi(.accent))
                        .padding(.top, 8)
                }
            }
        }
        .padding(32)
    }

    private var folderBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                folderPill(
                    id: nil,
                    icon: .layers,
                    name: "All",
                    count: store.sidebarAgents.count + store.rooms.count + store.featuredUsers.count + store.chats.count,
                    hasAttention: store.chats.contains(where: \.asking)
                )
                ForEach(store.folders) { folder in
                    let matchingChats = store.chats.filter { store.matchesFolder(folder, chat: $0) }
                    folderPill(
                        id: folder.id,
                        icon: folder.lucideIcon,
                        name: folder.name,
                        count: store.folderCount(folder),
                        hasAttention: matchingChats.contains(where: \.asking)
                    )
                    .contextMenu {
                        Button("Edit folder…") { editingFolder = folder }
                        Button("Delete folder", role: .destructive) {
                            Task { await store.deleteFolder(folder.id, nodes: model.nodes) }
                        }
                    }
                }
                Button {
                    creatingFolder = true
                } label: {
                    LucideIcon(icon: .plus, size: .sm, label: "New folder")
                        .foregroundStyle(ADI.ink3)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(ADI.chip, in: Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(ADI.bgSide)
    }

    private func folderPill(
        id: String?,
        icon: Lucide,
        name: String,
        count: Int,
        hasAttention: Bool
    ) -> some View {
        let selected = store.activeFolderID == id
        return Button {
            store.activeFolderID = id
        } label: {
            HStack(spacing: 6) {
                LucideIcon(icon: icon, size: .sm)
                    .foregroundStyle(selected ? ADI.ink : ADI.ink3)
                Text(name)
                    .font(ADI.sans(12.5, selected ? .medium : .regular))
                    .foregroundStyle(selected ? ADI.ink : ADI.ink2)
                if hasAttention {
                    StatusDot(color: ADI.warn)
                } else if count > 0 {
                    Text("\(count)")
                        .font(ADI.TextStyle.label.monospacedDigit())
                        .foregroundStyle(ADI.ink3)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(selected ? ADI.bgActive : ADI.chip, in: Capsule())
            .overlay(Capsule().stroke(selected ? ADI.lineStrong : Color.clear, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private var list: some View {
        List {
            if !store.allAwaits.isEmpty, query.trimmingCharacters(in: .whitespaces).isEmpty {
                Button {
                    showingAwaits = true
                } label: {
                    HStack(spacing: 8) {
                        LucideIcon(icon: .clock, size: .sm)
                            .foregroundStyle(ADI.ink2)
                        Text(store.allAwaits.count == 1
                            ? "1 active await"
                            : "\(store.allAwaits.count) active awaits")
                            .font(ADI.sans(13, .medium))
                            .foregroundStyle(ADI.ink)
                        Spacer(minLength: 8)
                        LucideIcon(icon: .chevronRight, size: .sm)
                            .foregroundStyle(ADI.ink3)
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .adiRow()
            }
            // Top unified block (matches desktop AppChatSidebar: rooms, pinned chats, featured agents, people)
            ForEach(shownRooms) { entry in
                NavigationLink(value: AdiDestination.app(AppRoute(
                    node: entry.node, service: "app", path: "/chats"))
                ) {
                    HStack(spacing: 10) {
                        LucideIcon(icon: .users)
                            .foregroundStyle(ADI.ink2)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(entry.displayTitle)
                                .font(ADI.sans(15))
                                .foregroundStyle(ADI.ink)
                                .lineLimit(1)
                            HStack(spacing: 6) {
                                if !entry.room.participantLabels.isEmpty {
                                    Text(entry.room.participantLabels.prefix(3).joined(separator: ", "))
                                        .lineLimit(1)
                                }
                                if model.nodes.count > 1 {
                                    Text(entry.node)
                                        .lineLimit(1)
                                }
                            }
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        }
                        Spacer(minLength: 6)
                        Chip(text: "Room")
                    }
                    .padding(.vertical, 4)
                }
                .adiRow()
            }
            ForEach(shownPinned) { chat in
                chatRowLink(chat)
            }
            ForEach(shownAgents) { agent in
                let pinned = store.isPinned(agent: agent)
                NavigationLink(value: AdiDestination.chat(ChatRoute(
                    node: agent.node, agent: agent.name, runID: nil, title: agent.name))
                ) {
                    AgentSidebarRow(
                        agent: agent,
                        pinned: pinned,
                        stats: store.agentStats(for: agent),
                        showsNode: model.nodes.count > 1
                    )
                }
                .accessibilityIdentifier("agent-row")
                .adiRow()
                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                    Button {
                        store.togglePin(agent: agent)
                    } label: {
                        Label { Text(pinned ? "Unpin" : "Pin") } icon: { LucideIcon(icon: .pin) }
                    }
                    .tint(pinned ? ADI.bgActive : ADI.accent)
                }
                .contextMenu {
                    Button(pinned ? "Unpin" : "Pin") {
                        store.togglePin(agent: agent)
                    }
                    Button("New chat") {
                        path.append(AdiDestination.chat(ChatRoute(
                            node: agent.node, agent: agent.name, runID: nil, title: agent.name)))
                    }
                    if !store.folders.isEmpty {
                        Menu("Folders") {
                            ForEach(store.folders) { folder in
                                let included = store.matchesFolder(folder, agent: agent)
                                Button(included ? "✓ \(folder.name)" : folder.name) {
                                    Task { await store.toggleAgent(agent, in: folder, nodes: model.nodes) }
                                }
                            }
                        }
                    }
                    Button(store.isFeatured(agent: agent) ? "Remove from Chats" : "Add to Chats") {
                        Task { await store.toggleFeatured(agent: agent, nodes: model.nodes) }
                    }
                    Button("Copy ADI link") {
                        Platform.copy("[[adi:agent:\(agent.name)]]")
                    }
                }
            }
            ForEach(shownUsers) { entry in
                NavigationLink(value: AdiDestination.app(AppRoute(
                    node: entry.node, service: "app", path: "/chats"))
                ) {
                    HStack(spacing: 10) {
                        LucideIcon(icon: .user)
                            .foregroundStyle(ADI.ink2)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(entry.user.displayName)
                                .font(ADI.sans(15))
                                .foregroundStyle(ADI.ink)
                                .lineLimit(1)
                            HStack(spacing: 6) {
                                Text("@\(entry.user.petname)")
                                    .font(ADI.mono(11.5))
                                if model.nodes.count > 1 {
                                    Text(entry.node)
                                }
                            }
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                            .lineLimit(1)
                        }
                        Spacer(minLength: 6)
                        if entry.user.active {
                            StatusDot(color: ADI.ok)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .adiRow()
            }

            // Active / recent threads block below the top block
            if !shownRecent.isEmpty {
                if hasTopBlock {
                    Text("Recent")
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                        .padding(.top, 6)
                        .adiRow()
                }
                ForEach(shownRecent) { chat in
                    chatRowLink(chat)
                }
            }

            if !hasTopBlock, shownRecent.isEmpty, let folder = activeFolder {
                VStack(alignment: .leading, spacing: 8) {
                    Text("No items in “\(folder.name)”.")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink2)
                    HStack(spacing: 8) {
                        Button("Edit folder") { editingFolder = folder }
                            .buttonStyle(.adi(.normal, .small))
                        Button("Show all") { store.activeFolderID = nil }
                            .buttonStyle(.adi(.quiet, .small))
                    }
                }
                .adiRow()
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 0, for: .scrollContent)
        .refreshable {
            await store.refresh(model.nodes)
            await store.refreshFolderCatalog(model.nodes)
        }
    }

    @ViewBuilder
    private func chatRowLink(_ chat: Chat) -> some View {
        NavigationLink(value: AdiDestination.chat(ChatRoute(
            node: chat.node, agent: chat.agent, runID: chat.runID, title: chat.title))
        ) {
            ChatRow(chat: chat, showsNode: model.nodes.count > 1)
        }
        .accessibilityIdentifier("chat")
        .adiRow()
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                act(on: chat) {
                    try await $0.star(agent: chat.agent, run: chat.runID, starred: !chat.pinned)
                }
            } label: {
                Label { Text(chat.pinned ? "Unpin" : "Pin") } icon: { LucideIcon(icon: .pin) }
            }
            .tint(chat.pinned ? ADI.bgActive : ADI.accent)
        }
        .swipeActions(edge: .trailing) {
            Button("Hide") {
                act(on: chat) { try await $0.hide(agent: chat.agent, run: chat.runID) }
            }
            .tint(ADI.bgActive)
        }
        .contextMenu {
            Button("Rename…") {
                title = chat.title
                renaming = chat
            }
            Button(chat.pinned ? "Unpin" : "Pin") {
                act(on: chat) {
                    try await $0.star(agent: chat.agent, run: chat.runID, starred: !chat.pinned)
                }
            }
            if !store.folders.isEmpty {
                Menu("Folders") {
                    ForEach(store.folders) { folder in
                        let included = store.matchesFolder(folder, chat: chat)
                        Button(included ? "✓ \(folder.name)" : folder.name) {
                            Task { await store.toggleChat(chat, in: folder, nodes: model.nodes) }
                        }
                    }
                }
            }
            Button("Copy ADI link") {
                Platform.copy("[[adi:chat:\(chat.agent)/\(chat.runID)|\(chat.title)]]")
            }
            Button("Hide") {
                act(on: chat) { try await $0.hide(agent: chat.agent, run: chat.runID) }
            }
        }
    }

    private var hasTopBlock: Bool {
        !shownRooms.isEmpty || !shownPinned.isEmpty || !shownAgents.isEmpty || !shownUsers.isEmpty
    }

    private var activeFolder: ChatFolder? {
        guard let id = store.activeFolderID else { return nil }
        return store.folders.first { $0.id == id }
    }

    private var shownChats: [Chat] {
        var rows = store.chats
        if let folder = activeFolder {
            rows = rows.filter { store.matchesFolder(folder, chat: $0) }
        }
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return rows }
        return rows.filter {
            $0.title.localizedCaseInsensitiveContains(needle)
                || $0.agent.localizedCaseInsensitiveContains(needle)
                || $0.node.localizedCaseInsensitiveContains(needle)
        }
    }

    private var shownPinned: [Chat] { shownChats.filter(\.pinned) }
    private var shownRecent: [Chat] { shownChats.filter { !$0.pinned } }

    private var shownRooms: [ScopedCustomRoom] {
        let base = activeFolder.map { store.matchingRooms(for: $0) } ?? store.rooms
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return base }
        return base.filter {
            $0.displayTitle.localizedCaseInsensitiveContains(needle)
                || $0.node.localizedCaseInsensitiveContains(needle)
        }
    }

    private var shownUsers: [ScopedFleetUser] {
        let base = store.visibleUsers(for: activeFolder)
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return base }
        return base.filter {
            $0.user.displayName.localizedCaseInsensitiveContains(needle)
                || $0.user.petname.localizedCaseInsensitiveContains(needle)
                || $0.node.localizedCaseInsensitiveContains(needle)
        }
    }

    private var shownAgents: [ChatAgent] {
        let base = store.visibleAgents(for: activeFolder)
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return base }
        return base.filter {
            $0.name.localizedCaseInsensitiveContains(needle)
                || ($0.project ?? "").localizedCaseInsensitiveContains(needle)
                || $0.node.localizedCaseInsensitiveContains(needle)
        }
    }

    private func act(on chat: Chat, _ change: @escaping (NodeAPI) async throws -> Void) {
        Task { failure = await store.apply(chat, change) }
    }
}

/// One agent card row in the Chats list (mirrors desktop `AgentCardContent`).
private struct AgentSidebarRow: View {
    let agent: ChatAgent
    let pinned: Bool
    let stats: (asking: Int, running: Int, awaiting: Int)
    let showsNode: Bool

    private var isRunning: Bool { stats.running > 0 || agent.running }

    private var status: (color: Color, text: String)? {
        if stats.asking > 0 { return (ADI.warn, "Needs answer") }
        if isRunning { return (Color(hex: 0x60A5FA), "Running") }
        if stats.awaiting > 0 { return (ADI.ink3, "Awaiting") }
        return nil
    }

    private var meta: String {
        var parts: [String] = []
        if let project = agent.project, !project.isEmpty { parts.append(project) }
        if showsNode { parts.append(agent.node) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        HStack(spacing: 11) {
            AgentAvatarBadge(node: agent.node, avatar: agent.avatar, avatarUrl: agent.avatarUrl)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(agent.name)
                        .font(ADI.sans(15, (stats.asking > 0 || isRunning) ? .semibold : .medium))
                        .foregroundStyle(ADI.ink)
                        .lineLimit(1)
                    if pinned {
                        LucideIcon(icon: .pin, size: .sm, label: "Pinned")
                            .foregroundStyle(ADI.ink3)
                    }
                }
                if let status {
                    HStack(spacing: 6) {
                        StatusDot(color: status.color)
                        Text(status.text)
                        if showsNode {
                            Text("·")
                            Text(agent.node)
                        }
                    }
                    .font(ADI.TextStyle.label)
                    .foregroundStyle(ADI.ink3)
                    .lineLimit(1)
                } else if !meta.isEmpty {
                    Text(meta)
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            if stats.asking > 0 {
                countBadge(stats.asking, fill: ADI.accent, fg: ADI.onAccent)
            }
            if stats.running > 0 {
                countBadge(stats.running, fill: Color(hex: 0x3B82F6), fg: .white)
            } else if stats.awaiting > 0 {
                countBadge(stats.awaiting, fill: ADI.bgActive, fg: ADI.ink2)
            }
        }
        .padding(.vertical, 5)
    }

    private func countBadge(_ count: Int, fill: Color, fg: Color) -> some View {
        Text("\(count)")
            .font(ADI.sans(11, .semibold).monospacedDigit())
            .foregroundStyle(fg)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(fill, in: Capsule())
    }
}

/// Cached in-memory avatar loader for both bundled preset avatars (`preset:<id>`)
/// and uploaded `/api/agents/avatar/<file>` images fetched over the mesh.
@MainActor
private final class AgentAvatarCache {
    static let shared = AgentAvatarCache()
    private var images: [String: PlatformImage] = [:]

    func preset(named id: String) -> PlatformImage? {
        let key = "preset::\(id)"
        if let hit = images[key] { return hit }
        let url = Bundle.main.url(forResource: id, withExtension: "webp", subdirectory: "agent-avatars")
            ?? Bundle.main.url(forResource: id, withExtension: "webp")
        guard let url, let img = PlatformImage(contentsOfFile: url.path) else { return nil }
        images[key] = img
        return img
    }

    func cached(node: String, path: String) -> PlatformImage? {
        images["\(node)::\(path)"]
    }

    func load(node: String, path: String) async -> PlatformImage? {
        let key = "\(node)::\(path)"
        if let hit = images[key] { return hit }
        guard let data = try? await NodeAPI(node: node).fetchData(path),
              let img = PlatformImage(data: data)
        else { return nil }
        images[key] = img
        return img
    }
}

#if os(iOS)
private typealias PlatformImage = UIImage
#else
private typealias PlatformImage = NSImage
#endif

struct AgentAvatarBadge: View {
    let node: String
    let avatar: String?
    let avatarUrl: String?
    var size: CGFloat = 34
    @State private var remoteImage: PlatformImage?

    private var presetImage: PlatformImage? {
        guard let raw = avatar?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.hasPrefix("preset:")
        else { return nil }
        let id = String(raw.dropFirst("preset:".count))
        guard !id.isEmpty else { return nil }
        return AgentAvatarCache.shared.preset(named: id)
    }

    private var uploadPath: String? {
        if let url = avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !url.isEmpty {
            return url
        }
        if let raw = avatar?.trimmingCharacters(in: .whitespacesAndNewlines),
           raw.hasPrefix("upload:")
        {
            let file = String(raw.dropFirst("upload:".count))
            guard !file.isEmpty, !file.contains("/"), !file.contains("..") else { return nil }
            let encoded = file.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? file
            return "/api/agents/avatar/\(encoded)"
        }
        return nil
    }

    private var resolvedImage: PlatformImage? {
        presetImage ?? remoteImage
    }

    var body: some View {
        Group {
            if let image = resolvedImage {
                #if os(iOS)
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .background(Color.white)
                #else
                Image(nsImage: image)
                    .resizable()
                    .scaledToFill()
                    .background(Color.white)
                #endif
            } else {
                ZStack {
                    Circle()
                        .fill(ADI.bgRaise)
                    LucideIcon(icon: .bot, size: size >= 48 ? .xl : (size <= 28 ? .sm : .md))
                        .foregroundStyle(Color(hex: 0x38BDF8))
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .overlay(Circle().stroke(ADI.line, lineWidth: 1))
        .task(id: "\(node)::\(uploadPath ?? "")") {
            guard presetImage == nil, let path = uploadPath else {
                remoteImage = nil
                return
            }
            if let hit = AgentAvatarCache.shared.cached(node: node, path: path) {
                remoteImage = hit
            } else {
                remoteImage = await AgentAvatarCache.shared.load(node: node, path: path)
            }
        }
    }
}

/// One chat, as a row.
private struct ChatRow: View {
    let chat: Chat
    let showsNode: Bool

    /// The dot before the title, in the control panel's own three colours: yellow for a question
    /// waiting on its person, blue for running, grey for waiting on a wake. The blue is the
    /// panel's (`blue-400`), restated here because the token file has no blue — it is the one
    /// place the app needs to tell "working" from "needs you" at a glance, in a list.
    private var status: (color: Color, label: String)? {
        switch chat.activity {
        case .asking: (ADI.warn, "Needs your answer")
        case .running: (Color(hex: 0x60A5FA), "Running")
        case .awaiting: (ADI.ink3, "Awaiting")
        case .pinned, .idle: nil
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                if let status {
                    StatusDot(color: status.color)
                        .accessibilityLabel(status.label)
                        .accessibilityHidden(false)
                }
                Text(chat.title)
                    .font(ADI.sans(15))
                    .foregroundStyle(ADI.ink)
                    .lineLimit(1)
                if chat.pinned {
                    LucideIcon(icon: .pin, size: .sm, label: "Pinned")
                        .foregroundStyle(ADI.ink3)
                }
            }
            HStack(spacing: 6) {
                Text(chat.agent)
                    .font(ADI.sans(12, .medium))
                    .foregroundStyle(ADI.ink2)
                    .lineLimit(1)
                if showsNode {
                    Text(chat.node)
                        .lineLimit(1)
                }
                Text(chat.lastActivity, format: .relative(presentation: .named, unitsStyle: .abbreviated))
                    .monospacedDigit()
                    .layoutPriority(1)
            }
            .font(ADI.TextStyle.label)
            .foregroundStyle(ADI.ink3)
        }
        .padding(.vertical, 4)
    }
}

/// Pick the agent a new chat is with.
struct NewChatView: View {
    let store: ChatStore
    let nodes: [Node]
    let pick: (ChatAgent) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var loading = true

    var body: some View {
        NavigationStack {
            Group {
                if store.agents.isEmpty {
                    VStack(spacing: 12) {
                        if loading {
                            ProgressView().controlSize(.large)
                            Text("Asking your machines for their agents…")
                                .font(ADI.TextStyle.small)
                                .foregroundStyle(ADI.ink3)
                        } else {
                            LucideIcon(icon: .bot, size: .xl)
                                .foregroundStyle(ADI.ink3)
                            Text(store.agentFailures.isEmpty
                                ? "No agents on your machines yet."
                                : "Your machines could not be reached. The event log on the Fleet tab says why.")
                                .font(ADI.TextStyle.small)
                                .foregroundStyle(ADI.ink2)
                                .multilineTextAlignment(.center)
                                .frame(maxWidth: 320)
                        }
                    }
                    .padding(32)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    list
                }
            }
            .background(ADI.bg)
            .navigationTitle("New chat")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
            .task {
                await store.refreshAgents(nodes)
                loading = false
            }
        }
        #if os(macOS)
        .frame(minWidth: 420, minHeight: 460)
        #endif
    }

    private var found: [ChatAgent] {
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return store.agents }
        return store.agents.filter {
            $0.name.localizedCaseInsensitiveContains(needle)
                || $0.node.localizedCaseInsensitiveContains(needle)
                || ($0.project ?? "").localizedCaseInsensitiveContains(needle)
        }
    }

    private var list: some View {
        List {
            ForEach(found) { row($0) }
            if found.isEmpty {
                Text("No agents match your search.")
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink2)
                    .adiRow()
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .searchable(text: $query, prompt: "Search agents")
    }

    private func row(_ agent: ChatAgent) -> some View {
        Button {
            pick(agent)
        } label: {
            HStack(spacing: 10) {
                AgentAvatarBadge(node: agent.node, avatar: agent.avatar, avatarUrl: agent.avatarUrl)
                Text(agent.name)
                    .font(ADI.sans(15))
                    .foregroundStyle(ADI.ink)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if nodes.count > 1 {
                    Text(agent.node)
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                        .lineLimit(1)
                }
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .adiRow()
        .accessibilityIdentifier("agent")
        .contextMenu {
            Button(store.isFeatured(agent: agent) ? "Remove from Chats" : "Add to Chats") {
                Task { await store.toggleFeatured(agent: agent, nodes: nodes) }
            }
        }
    }
}

/// Create or edit a chat folder / dir filter — full parity with desktop `ChatFoldersDialog`.
private struct ChatFolderEditorSheet: View {
    let existing: ChatFolder?
    let store: ChatStore
    let nodes: [Node]
    var onDelete: (() -> Void)? = nil
    let onSave: (ChatFolder) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var draft: ChatFolder
    @State private var itemSearch = ""
    @State private var itemFilter: PickerKind = .all
    @State private var loadingCatalog = false

    private enum PickerKind: String, CaseIterable, Identifiable {
        case all = "All"
        case agents = "Agents"
        case users = "People"
        case rooms = "Rooms"
        case chats = "Chats"
        var id: String { rawValue }
    }

    init(
        existing: ChatFolder?,
        store: ChatStore,
        nodes: [Node],
        onDelete: (() -> Void)? = nil,
        onSave: @escaping (ChatFolder) -> Void
    ) {
        self.existing = existing
        self.store = store
        self.nodes = nodes
        self.onDelete = onDelete
        self.onSave = onSave
        _draft = State(initialValue: existing ?? ChatFolder(id: "", name: "", icon: "folder"))
    }

    private var availableSources: [String] {
        var set = Set(nodes.map(\.petname))
        for src in draft.include_sources { set.insert(src) }
        return set.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }

    private var availableProjects: [String] {
        var set = Set(store.projects)
        for proj in draft.include_projects { set.insert(proj) }
        return set.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }

    private var allPickable: [ChatFolderCandidate] {
        store.pickableFolderItems()
    }

    private var matchCount: Int {
        allPickable.filter { draft.matches($0) }.count
    }

    private var filteredPickable: [ChatFolderCandidate] {
        let needle = itemSearch.trimmingCharacters(in: .whitespacesAndNewlines)
        return allPickable.filter { item in
            switch itemFilter {
            case .all: break
            case .agents: guard item.type == .agents else { return false }
            case .users: guard item.type == .users else { return false }
            case .rooms: guard item.type == .rooms else { return false }
            case .chats: guard item.type == .pinned || item.type == .threads else { return false }
            }
            guard !needle.isEmpty else { return true }
            return item.label.localizedCaseInsensitiveContains(needle)
                || item.subtitle.localizedCaseInsensitiveContains(needle)
                || (item.project ?? "").localizedCaseInsensitiveContains(needle)
                || item.source.localizedCaseInsensitiveContains(needle)
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    nameSection
                    iconSection
                    typesSection
                    if availableSources.count > 1 || !draft.include_sources.isEmpty {
                        machinesSection
                    }
                    if !availableProjects.isEmpty {
                        projectsSection
                    }
                    includedItemsSection

                    if let onDelete {
                        Button("Delete folder", role: .destructive) {
                            onDelete()
                            dismiss()
                        }
                        .buttonStyle(.adi(.danger, wide: true))
                        .padding(.top, 4)
                    }
                }
                .padding(20)
            }
            .background(ADI.bg)
            .navigationTitle(existing == nil ? "New folder" : "Edit folder")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        let cleanName = String(draft.name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32))
                        guard !cleanName.isEmpty else { return }
                        let slug = cleanName.lowercased()
                            .map { $0.isLetter || $0.isNumber ? String($0) : "-" }
                            .joined()
                            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
                        let folderID: String
                        if let existingID = existing?.id, !existingID.isEmpty {
                            folderID = existingID
                        } else {
                            let existingIDs = Set(store.folders.map(\.id))
                            let base = (slug.isEmpty || slug == "all") ? "folder" : slug
                            if !existingIDs.contains(base) {
                                folderID = base
                            } else {
                                var suffix = 2
                                while existingIDs.contains("\(base)-\(suffix)") { suffix += 1 }
                                folderID = "\(base)-\(suffix)"
                            }
                        }
                        var saved = draft
                        saved.id = folderID
                        saved.name = cleanName
                        onSave(saved)
                        dismiss()
                    }
                    .disabled(draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .task {
                loadingCatalog = true
                await store.refreshFolderCatalog(nodes)
                loadingCatalog = false
            }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 580)
        #endif
    }

    private var nameSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Folder name")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            TextField("e.g. Work, Ops, Agents", text: $draft.name)
                .font(ADI.TextStyle.ui)
                .foregroundStyle(ADI.ink)
                .adiField()
        }
    }

    private var iconSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Icon")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 40), spacing: 8)], spacing: 8) {
                ForEach(ChatFolder.iconOptions, id: \.self) { key in
                    let selected = (draft.icon ?? "folder") == key
                    let sample = ChatFolder(id: key, name: key, icon: key)
                    Button {
                        draft.icon = key
                    } label: {
                        LucideIcon(icon: sample.lucideIcon)
                            .foregroundStyle(selected ? ADI.ink : ADI.ink3)
                            .frame(width: 38, height: 38)
                            .background(
                                selected ? ADI.bgActive : ADI.bgRaise,
                                in: RoundedRectangle(cornerRadius: ADI.Radius.md)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: ADI.Radius.md)
                                    .stroke(selected ? ADI.lineStrong : ADI.line, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private var typesSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Include chat types")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            WrapFlowLayout(spacing: 8) {
                ForEach(ChatFolderItemType.allCases) { option in
                    let active = draft.include_types.contains(option.rawValue)
                    togglePill(label: option.label, icon: active ? .check : option.icon, active: active) {
                        if active {
                            draft.include_types.removeAll { $0 == option.rawValue }
                        } else {
                            draft.include_types.append(option.rawValue)
                        }
                    }
                }
            }
            Text("Leave all types unselected to build a manually curated folder.")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
        }
    }

    private var machinesSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Filter by machine")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            WrapFlowLayout(spacing: 8) {
                ForEach(availableSources, id: \.self) { src in
                    let active = draft.include_sources.contains(src)
                    togglePill(label: src, icon: active ? .check : .monitor, active: active) {
                        if active {
                            draft.include_sources.removeAll { $0 == src }
                        } else {
                            draft.include_sources.append(src)
                        }
                    }
                }
            }
        }
    }

    private var projectsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Filter by project")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            WrapFlowLayout(spacing: 8) {
                ForEach(availableProjects, id: \.self) { proj in
                    let active = draft.include_projects.contains(proj)
                    togglePill(label: proj, icon: active ? .check : nil, active: active) {
                        if active {
                            draft.include_projects.removeAll { $0 == proj }
                        } else {
                            draft.include_projects.append(proj)
                        }
                    }
                }
            }
        }
    }

    private var includedItemsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Included agents, people & chats")
                    .font(ADI.TextStyle.label)
                    .foregroundStyle(ADI.ink3)
                Spacer()
                if loadingCatalog {
                    ProgressView().controlSize(.mini)
                }
                Text("\(matchCount) \(matchCount == 1 ? "match" : "matches")")
                    .font(ADI.TextStyle.label.monospacedDigit())
                    .foregroundStyle(ADI.ink3)
            }

            HStack(spacing: 8) {
                LucideIcon(icon: .search, size: .sm)
                    .foregroundStyle(ADI.ink3)
                TextField("Filter agents, people, rooms, chats…", text: $itemSearch)
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink)
                    .adiNoAutocap()
                    .autocorrectionDisabled()
                if !itemSearch.isEmpty {
                    Button { itemSearch = "" } label: {
                        LucideIcon(icon: .x, size: .sm, label: "Clear")
                            .foregroundStyle(ADI.ink3)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: ADI.Radius.md))
            .overlay(RoundedRectangle(cornerRadius: ADI.Radius.md).stroke(ADI.line, lineWidth: 1))

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(PickerKind.allCases) { kind in
                        let selected = itemFilter == kind
                        Button {
                            itemFilter = kind
                        } label: {
                            Text(kind.rawValue)
                                .font(ADI.sans(12, selected ? .medium : .regular))
                                .foregroundStyle(selected ? ADI.ink : ADI.ink2)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(selected ? ADI.bgActive : ADI.chip, in: Capsule())
                                .overlay(Capsule().stroke(selected ? ADI.lineStrong : Color.clear, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            VStack(spacing: 0) {
                if filteredPickable.isEmpty {
                    Text(loadingCatalog ? "Loading catalog…" : "No matching items.")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink3)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 18)
                } else {
                    ForEach(Array(filteredPickable.prefix(80).enumerated()), id: \.element.id) { idx, item in
                        if idx > 0 { Hairline() }
                        let included = draft.matches(item)
                        let byRule = draft.matchesRules(item)
                        let excluded = draft.exclude_items.contains(item.folderKey)
                        Button {
                            draft = draft.setting(item, included: !included)
                        } label: {
                            HStack(spacing: 10) {
                                ZStack {
                                    RoundedRectangle(cornerRadius: 4)
                                        .fill(included ? ADI.accent : Color.clear)
                                        .frame(width: 18, height: 18)
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 4)
                                                .stroke(included ? ADI.accent : ADI.lineStrong, lineWidth: 1)
                                        )
                                    if included {
                                        LucideIcon(icon: .check, size: .sm)
                                            .foregroundStyle(ADI.onAccent)
                                    }
                                }
                                LucideIcon(icon: item.type.icon, size: .sm)
                                    .foregroundStyle(ADI.ink3)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.label)
                                        .font(ADI.sans(13.5, .medium))
                                        .foregroundStyle(ADI.ink)
                                        .lineLimit(1)
                                    if !item.subtitle.isEmpty {
                                        Text(item.subtitle)
                                            .font(ADI.TextStyle.label)
                                            .foregroundStyle(ADI.ink3)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer(minLength: 6)
                                if excluded {
                                    Chip(text: "Excluded")
                                } else if byRule, included {
                                    Chip(text: "By rule")
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if filteredPickable.count > 80 {
                        Hairline()
                        Text("Showing first 80 of \(filteredPickable.count) — search to narrow.")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 10)
                    }
                }
            }
            .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: ADI.Radius.md))
            .overlay(RoundedRectangle(cornerRadius: ADI.Radius.md).stroke(ADI.line, lineWidth: 1))
        }
    }

    private func togglePill(label: String, icon: Lucide?, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let icon {
                    LucideIcon(icon: icon, size: .sm)
                        .foregroundStyle(active ? ADI.ink : ADI.ink3)
                }
                Text(label)
                    .font(ADI.sans(12.5, active ? .medium : .regular))
                    .foregroundStyle(active ? ADI.ink : ADI.ink2)
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(active ? ADI.bgActive : ADI.bgRaise, in: Capsule())
            .overlay(Capsule().stroke(active ? ADI.lineStrong : ADI.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }
}

/// Simple left-aligned wrapping flow layout for filter pills.
private struct WrapFlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0, x + size.width > maxWidth {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: maxWidth.isFinite ? maxWidth : x, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}
