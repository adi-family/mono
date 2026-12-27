import Foundation
import SwiftUI

/// One conversation, as the list shows it: a run of an agent on a node.
struct Chat: Identifiable, Hashable {
    let node: String
    let agent: String
    let runID: String
    let title: String
    let lastActivity: Date
    let running: Bool
    let pinned: Bool
    /// The agent is waiting on an answer from its person.
    let asking: Bool
    /// Active awaits registered by this run.
    let awaits: [AgentAwait]
    /// Who started this run (`human`, `human:<user>`, `agent:<name>`, etc.).
    let launchedBy: String?
    /// Optional project owning this agent, used for folder project rules.
    let project: String?

    var awaiting: Bool { !awaits.isEmpty }
    var id: String { "\(node)/\(agent)/\(runID)" }

    /// What the chat is doing, most pressing first. It is both the dot before the title and the
    /// first key the list is sorted by.
    enum Activity: Int, Comparable {
        /// It asked its person something and is stopped until they answer.
        case asking
        case running
        /// Waiting on a wake it left itself.
        case awaiting
        case pinned
        case idle

        static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
    }

    var activity: Activity {
        if asking { return .asking }
        if running { return .running }
        if awaiting { return .awaiting }
        return pinned ? .pinned : .idle
    }
}

/// An agent a new conversation can be started with, and an agent card in the Chats list.
struct ChatAgent: Identifiable, Hashable {
    let node: String
    let name: String
    let project: String?
    var starred: Bool = false
    var running: Bool = false
    var avatar: String? = nil
    var avatarUrl: String? = nil

    var id: String { "\(node)/\(name)" }
}

/// One custom chat room scoped to its owning machine.
struct ScopedCustomRoom: Identifiable, Hashable {
    let node: String
    let room: CustomChatSummaryDTO
    var id: String { "\(node)/\(room.id)" }
    var displayTitle: String {
        let trimmed = room.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if !room.participantLabels.isEmpty {
            return room.participantLabels.prefix(3).joined(separator: ", ")
        }
        return room.id
    }
}

/// One paired fleet user scoped to the machine that knows them.
struct ScopedFleetUser: Identifiable, Hashable {
    let node: String
    let user: FleetUserDTO
    var id: String { "\(node)/\(user.petname)" }
}

/// Every conversation on every paired node, organized by chat folders (dirs).
@MainActor
@Observable
final class ChatStore {
    /// Selected chat folder/dir ID (`nil` means "All").
    var activeFolderID: String? = UserDefaults.standard.string(forKey: "chat.activeFolder") {
        didSet {
            if let activeFolderID {
                UserDefaults.standard.set(activeFolderID, forKey: "chat.activeFolder")
            } else {
                UserDefaults.standard.removeObject(forKey: "chat.activeFolder")
            }
        }
    }

    private(set) var chats: [Chat] = []
    /// Synced + locally saved chat folders (dirs).
    private(set) var folders: [ChatFolder] = ChatStore.loadLocalFolders()
    /// Agents featured as rows in the Chats list (synced from `/api/user/me/config`'s `featured_agents`).
    private(set) var featuredAgents: [ChatAgent] = []
    /// Paired fleet users featured as rows in the Chats list (synced from `featured_users`).
    private(set) var featuredUsers: [ScopedFleetUser] = []
    /// Agent IDs (`<node>/<name>`) pinned to the top of the Chats list.
    private(set) var pinnedAgentIDs: [String] = UserDefaults.standard.stringArray(forKey: "chat.pinnedAgents") ?? []
    /// Known projects across paired nodes (from GraphQL `projects` + agents).
    private(set) var projects: [String] = []
    /// Custom chat rooms across paired nodes (for folder membership & picking).
    private(set) var rooms: [ScopedCustomRoom] = []
    /// Paired fleet users across paired nodes (for folder membership & picking).
    private(set) var users: [ScopedFleetUser] = []
    /// Raw server user configs per node (for saving folder edits back cleanly).
    private var serverConfigs: [String: UserConfigDTO] = [:]
    /// Which node's config owns each folder ID so edits write back to the right machine.
    private var folderOwners: [String: String] = [:]
    /// Cached project per `node/agent` so folder project rules match chats.
    private var agentProjects: [String: String] = [:]
    private var projectsByNode: [String: [String]] = [:]
    private var roomsByNode: [String: [ScopedCustomRoom]] = [:]
    private var usersByNode: [String: [ScopedFleetUser]] = [:]
    private var lastNodes: [Node] = []
    private var agentsLoadedNodes: Set<String> = []
    private var catalogLoadedNodes: Set<String> = []
    /// Every active await across all chats and paired nodes.
    var allAwaits: [PendingAwait] {
        chats
            .flatMap { chat in
                chat.awaits.map { item in
                    PendingAwait(
                        node: chat.node,
                        agent: chat.agent,
                        runID: chat.runID,
                        chatTitle: chat.title,
                        item: item
                    )
                }
            }
            .sorted { lhs, rhs in
                switch (lhs.item.at, rhs.item.at) {
                case let (a?, b?) where a != b: return a < b
                case (_?, nil): return true
                case (nil, _?): return false
                default: return lhs.item.createdAt > rhs.item.createdAt
                }
            }
    }
    /// Every runnable non-interactive agent across paired nodes, sorted by name.
    private(set) var agents: [ChatAgent] = []
    /// Why a node's agents could not be read, by petname.
    private(set) var agentFailures: [String: String] = [:]

    private var agentsByNode: [String: [ChatAgent]] = [:]

    /// Ask every node for its agents.
    func refreshAgents(_ nodes: [Node]) async {
        let known = Set(nodes.map(\.petname))
        for gone in agentsByNode.keys where !known.contains(gone) { agentsByNode[gone] = nil }
        agentFailures = agentFailures.filter { known.contains($0.key) }
        agentsLoadedNodes.formIntersection(known)
        await withTaskGroup(of: Void.self) { group in
            for node in nodes {
                group.addTask { @MainActor in
                    do {
                        let loaded = try await NodeAPI(node: node.petname).agents()
                        for info in loaded {
                            if let project = info.project, !project.isEmpty {
                                self.agentProjects["\(node.petname)/\(info.name)"] = project
                            }
                        }
                        self.agentsByNode[node.petname] = loaded
                            .filter { $0.runnable && !$0.interactive }
                            .map {
                                ChatAgent(
                                    node: node.petname,
                                    name: $0.name,
                                    project: $0.project,
                                    starred: $0.starred,
                                    running: $0.running,
                                    avatar: $0.avatar,
                                    avatarUrl: $0.avatarUrl
                                )
                            }
                        self.agentFailures[node.petname] = nil
                        self.agentsLoadedNodes.insert(node.petname)
                        EventLog.shared.succeeded(node.petname, "Agents")
                    } catch {
                        self.agentFailures[node.petname] = error.localizedDescription
                        EventLog.shared.failed(node.petname, "Agents", error.localizedDescription)
                    }
                    self.agents = self.agentsByNode.values.joined().sorted {
                        $0.name.localizedStandardCompare($1.name) == .orderedAscending
                    }
                    self.rebuildFeatured(nodes: self.lastNodes)
                }
            }
        }
    }
    /// Why a node's chats could not be read, by petname.
    private(set) var failures: [String: String] = [:]
    /// Petnames that have answered at least once — what tells "no chats" from "not asked yet".
    private(set) var answered: Set<String> = []

    private var byNode: [String: [Chat]] = [:]

    func refresh(_ nodes: [Node]) async {
        lastNodes = nodes
        let known = Set(nodes.map(\.petname))
        for gone in byNode.keys where !known.contains(gone) { byNode[gone] = nil }
        failures = failures.filter { known.contains($0.key) }
        answered.formIntersection(known)
        agentsLoadedNodes.formIntersection(known)
        catalogLoadedNodes.formIntersection(known)
        await withTaskGroup(of: Void.self) { group in
            for node in nodes {
                group.addTask { @MainActor in await self.refresh(node.petname) }
            }
        }
        publish()
        Task { await refreshFolders(nodes) }
        let missingCatalog = nodes.filter {
            !agentsLoadedNodes.contains($0.petname) || !catalogLoadedNodes.contains($0.petname)
        }
        if !missingCatalog.isEmpty {
            Task { await refreshFolderCatalog(missingCatalog) }
        }
    }

    /// Refresh chat folders (dirs) from each node's `/api/user/me/config`.
    func refreshFolders(_ nodes: [Node]) async {
        let known = Set(nodes.map(\.petname))
        serverConfigs = serverConfigs.filter { known.contains($0.key) }
        await withTaskGroup(of: (String, UserConfigDTO?).self) { group in
            for node in nodes {
                let petname = node.petname
                group.addTask {
                    let cfg = try? await NodeAPI(node: petname).userConfig()
                    return (petname, cfg)
                }
            }
            for await (petname, cfg) in group {
                if let cfg { serverConfigs[petname] = cfg }
            }
        }
        rebuildFolders(nodes: nodes)
    }

    /// Refresh agents, projects, custom chat rooms, and paired fleet users for the folder editor.
    func refreshFolderCatalog(_ nodes: [Node]) async {
        let known = Set(nodes.map(\.petname))
        projectsByNode = projectsByNode.filter { known.contains($0.key) }
        roomsByNode = roomsByNode.filter { known.contains($0.key) }
        usersByNode = usersByNode.filter { known.contains($0.key) }

        await withTaskGroup(of: Void.self) { group in
            group.addTask { @MainActor in await self.refreshAgents(nodes) }
            for node in nodes {
                let petname = node.petname
                group.addTask { @MainActor in
                    let api = NodeAPI(node: petname)
                    async let projReq = try? api.projects()
                    async let roomsReq = try? api.customChats()
                    async let usersReq = try? api.fleetUsers()
                    let (projs, loadedRooms, loadedUsers) = await (projReq, roomsReq, usersReq)
                    if let projs {
                        self.projectsByNode[petname] = projs.map(\.id).filter { !$0.isEmpty }
                    }
                    if let loadedRooms {
                        self.roomsByNode[petname] = loadedRooms.map {
                            ScopedCustomRoom(node: petname, room: $0)
                        }
                    }
                    if let loadedUsers {
                        self.usersByNode[petname] = loadedUsers.map {
                            ScopedFleetUser(node: petname, user: $0)
                        }
                    }
                    if projs != nil || loadedRooms != nil || loadedUsers != nil {
                        self.catalogLoadedNodes.insert(petname)
                    }
                }
            }
        }
        rebuildCatalog()
    }

    private func rebuildCatalog() {
        var projSet = Set(projectsByNode.values.joined())
        for agent in agents {
            if let p = agent.project?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
                projSet.insert(p)
            }
        }
        for chat in chats {
            if let p = chat.project?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
                projSet.insert(p)
            }
        }
        projects = projSet.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        rooms = roomsByNode.values.joined().sorted {
            $0.displayTitle.localizedStandardCompare($1.displayTitle) == .orderedAscending
        }
        users = usersByNode.values.joined().sorted {
            $0.user.displayName.localizedStandardCompare($1.user.displayName) == .orderedAscending
        }
        rebuildFeatured(nodes: lastNodes)
    }

    private func rebuildFeatured(nodes: [Node]) {
        guard !nodes.isEmpty else {
            featuredAgents = []
            featuredUsers = []
            return
        }
        let knownNodes = Set(nodes.map(\.petname))
        let agentsByKey = Dictionary(uniqueKeysWithValues: agents.map { ("\($0.node)/\($0.name)", $0) })
        let usersByKey = Dictionary(uniqueKeysWithValues: users.map { ("\($0.node)/\($0.user.petname)", $0) })

        var builtAgents: [ChatAgent] = []
        var seenAgents: Set<String> = []
        var builtUsers: [ScopedFleetUser] = []
        var seenUsers: Set<String> = []

        for node in nodes {
            guard let cfg = serverConfigs[node.petname] else { continue }
            for raw in cfg.featured_agents {
                let (targetNode, name) = Self.parseFeatureID(raw, defaultNode: node.petname)
                guard knownNodes.contains(targetNode), !name.isEmpty else { continue }
                let id = "\(targetNode)/\(name)"
                guard seenAgents.insert(id).inserted else { continue }
                if let known = agentsByKey[id] {
                    builtAgents.append(known)
                } else {
                    builtAgents.append(ChatAgent(
                        node: targetNode,
                        name: name,
                        project: agentProjects[id]
                    ))
                }
            }
            for raw in cfg.featured_users {
                let (targetNode, petname) = Self.parseFeatureID(raw, defaultNode: node.petname)
                guard knownNodes.contains(targetNode), !petname.isEmpty else { continue }
                let id = "\(targetNode)/\(petname)"
                guard seenUsers.insert(id).inserted else { continue }
                if let known = usersByKey[id] {
                    builtUsers.append(known)
                }
            }
        }
        featuredAgents = builtAgents
        featuredUsers = builtUsers
    }

    private static func parseFeatureID(_ raw: String, defaultNode: String) -> (node: String, name: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let colon = trimmed.firstIndex(of: ":") else {
            return (defaultNode, trimmed)
        }
        let node = String(trimmed[..<colon]).trimmingCharacters(in: .whitespaces)
        let name = String(trimmed[trimmed.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
        return (node.isEmpty ? defaultNode : node, name)
    }

    func isFeatured(agent: ChatAgent) -> Bool {
        featuredAgents.contains { $0.node == agent.node && $0.name == agent.name }
    }

    /// Pin or unpin an agent row in the Chats list (persisted to `/api/user/me/config`'s `featured_agents`).
    func toggleFeatured(agent: ChatAgent, nodes: [Node]) async {
        let currently = isFeatured(agent: agent)
        let targetNode = nodes.first(where: { serverConfigs[$0.petname] != nil })?.petname
            ?? agent.node
        var cfg = serverConfigs[targetNode] ?? UserConfigDTO()
        let wireKey = agent.node == targetNode ? agent.name : "\(agent.node):\(agent.name)"
        if currently {
            cfg.featured_agents.removeAll {
                let (n, name) = Self.parseFeatureID($0, defaultNode: targetNode)
                return n == agent.node && name == agent.name
            }
            // Also remove from the agent's own node config if present there.
            if targetNode != agent.node, var other = serverConfigs[agent.node] {
                let before = other.featured_agents.count
                other.featured_agents.removeAll {
                    let (n, name) = Self.parseFeatureID($0, defaultNode: agent.node)
                    return n == agent.node && name == agent.name
                }
                if other.featured_agents.count != before,
                   let saved = try? await NodeAPI(node: agent.node).saveUserConfig(other)
                {
                    serverConfigs[agent.node] = saved
                }
            }
        } else if !cfg.featured_agents.contains(wireKey) {
            cfg.featured_agents.append(wireKey)
        }
        if let saved = try? await NodeAPI(node: targetNode).saveUserConfig(cfg) {
            serverConfigs[targetNode] = saved
        }
        rebuildFeatured(nodes: nodes)
    }

    /// Complete pickable catalog for the Chat Folders editor (agents, people, rooms, pinned & recent chats).
    func pickableFolderItems() -> [ChatFolderCandidate] {
        var out: [ChatFolderCandidate] = []
        var seen: Set<String> = []

        for agent in agents {
            let key = "agent:\(agent.node):\(agent.name)"
            guard seen.insert(key).inserted else { continue }
            let subParts = [agent.project, agent.node].compactMap { $0 }.filter { !$0.isEmpty }
            out.append(ChatFolderCandidate(
                folderKey: key,
                type: .agents,
                agentFolderKey: nil,
                source: agent.node,
                project: agent.project,
                label: agent.name,
                subtitle: subParts.joined(separator: " · ")
            ))
        }

        for entry in rooms {
            let key = "custom:\(entry.node):\(entry.room.id)"
            guard seen.insert(key).inserted else { continue }
            let members = entry.room.participantLabels.prefix(3).joined(separator: ", ")
            let sub = members.isEmpty ? entry.node : "\(members) · \(entry.node)"
            out.append(ChatFolderCandidate(
                folderKey: key,
                type: .rooms,
                agentFolderKey: nil,
                source: entry.node,
                project: nil,
                label: entry.displayTitle,
                subtitle: sub
            ))
        }

        for entry in users {
            let key = "user:\(entry.node):\(entry.user.petname)"
            guard seen.insert(key).inserted else { continue }
            out.append(ChatFolderCandidate(
                folderKey: key,
                type: .users,
                agentFolderKey: nil,
                source: entry.node,
                project: nil,
                label: entry.user.displayName,
                subtitle: "@\(entry.user.petname) · \(entry.node)"
            ))
        }

        for chat in chats {
            let cand = folderCandidate(for: chat)
            guard seen.insert(cand.folderKey).inserted else { continue }
            out.append(cand)
        }

        return out
    }

    func folderCandidate(for chat: Chat) -> ChatFolderCandidate {
        let type: ChatFolderItemType = chat.pinned ? .pinned : .threads
        let prefix = chat.pinned ? "pinned" : "thread"
        return ChatFolderCandidate(
            folderKey: "\(prefix):\(chat.node):\(chat.agent):\(chat.runID)",
            type: type,
            agentFolderKey: "agent:\(chat.node):\(chat.agent)",
            source: chat.node,
            project: chat.project ?? agentProjects["\(chat.node)/\(chat.agent)"],
            label: chat.title,
            subtitle: "\(chat.agent) · \(chat.node)"
        )
    }

    private func rebuildFolders(nodes: [Node]) {
        lastNodes = nodes
        var merged: [ChatFolder] = []
        var seen: Set<String> = []
        var owners: [String: String] = [:]
        for node in nodes {
            guard let cfg = serverConfigs[node.petname] else { continue }
            for raw in cfg.chat_folders {
                guard !raw.id.isEmpty, seen.insert(raw.id).inserted else { continue }
                merged.append(raw.normalizedFromNode(node.petname))
                owners[raw.id] = node.petname
            }
        }
        for local in Self.loadLocalFolders() where seen.insert(local.id).inserted {
            merged.append(local)
        }
        folderOwners = owners
        folders = merged
        rebuildFeatured(nodes: nodes)
        if let activeFolderID, !folders.contains(where: { $0.id == activeFolderID }) {
            self.activeFolderID = nil
        }
    }

    func saveFolder(_ folder: ChatFolder, nodes: [Node]) async {
        var local = Self.loadLocalFolders()
        if let idx = local.firstIndex(where: { $0.id == folder.id }) {
            local[idx] = folder
        } else {
            local.append(folder)
        }
        Self.saveLocalFolders(local)
        if let targetNode = folderOwners[folder.id] ?? nodes.first?.petname {
            var cfg = serverConfigs[targetNode] ?? UserConfigDTO()
            let wireFolder = folder.serializedForNode(targetNode)
            if let idx = cfg.chat_folders.firstIndex(where: { $0.id == wireFolder.id }) {
                cfg.chat_folders[idx] = wireFolder
            } else {
                cfg.chat_folders.append(wireFolder)
            }
            if let saved = try? await NodeAPI(node: targetNode).saveUserConfig(cfg) {
                serverConfigs[targetNode] = saved
            }
        }
        rebuildFolders(nodes: nodes)
    }

    func deleteFolder(_ id: String, nodes: [Node]) async {
        let local = Self.loadLocalFolders().filter { $0.id != id }
        Self.saveLocalFolders(local)
        for node in nodes {
            guard var cfg = serverConfigs[node.petname],
                  cfg.chat_folders.contains(where: { $0.id == id })
            else { continue }
            cfg.chat_folders.removeAll { $0.id == id }
            if let saved = try? await NodeAPI(node: node.petname).saveUserConfig(cfg) {
                serverConfigs[node.petname] = saved
            }
        }
        if activeFolderID == id { activeFolderID = nil }
        rebuildFolders(nodes: nodes)
    }

    /// Toggle a single chat in/out of `folder` and persist.
    func toggleChat(_ chat: Chat, in folder: ChatFolder, nodes: [Node]) async {
        let cand = folderCandidate(for: chat)
        let currentlyIn = folder.matches(cand)
        let updated = folder.setting(cand, included: !currentlyIn)
        await saveFolder(updated, nodes: nodes)
    }

    /// Toggle an agent row in/out of `folder` and persist.
    func toggleAgent(_ agent: ChatAgent, in folder: ChatFolder, nodes: [Node]) async {
        let cand = folderCandidate(for: agent)
        let currentlyIn = folder.matches(cand)
        let updated = folder.setting(cand, included: !currentlyIn)
        await saveFolder(updated, nodes: nodes)
    }

    func folderCandidate(for agent: ChatAgent) -> ChatFolderCandidate {
        ChatFolderCandidate(
            folderKey: "agent:\(agent.node):\(agent.name)",
            type: .agents,
            agentFolderKey: nil,
            source: agent.node,
            project: agent.project ?? agentProjects["\(agent.node)/\(agent.name)"],
            label: agent.name,
            subtitle: agent.node
        )
    }

    /// Whether `chat` belongs in `folder`, mirroring `apps/primary-ui/frontend/src/lib/chat-folders.ts`.
    func matchesFolder(_ folder: ChatFolder, chat: Chat) -> Bool {
        folder.matches(folderCandidate(for: chat))
    }

    func matchesFolder(_ folder: ChatFolder, agent: ChatAgent) -> Bool {
        folder.matches(folderCandidate(for: agent))
    }

    func agentStats(for agent: ChatAgent) -> (asking: Int, running: Int, awaiting: Int) {
        var asking = 0
        var running = 0
        var awaiting = 0
        for chat in chats where chat.node == agent.node && chat.agent == agent.name {
            if chat.asking { asking += 1 }
            else if chat.running { running += 1 }
            else if chat.awaiting { awaiting += 1 }
        }
        return (asking, running, awaiting)
    }

    func matchingRooms(for folder: ChatFolder) -> [ScopedCustomRoom] {
        rooms.filter { entry in
            folder.matches(ChatFolderCandidate(
                folderKey: "custom:\(entry.node):\(entry.room.id)",
                type: .rooms,
                agentFolderKey: nil,
                source: entry.node,
                project: nil,
                label: entry.displayTitle,
                subtitle: entry.node
            ))
        }
    }

    /// People rows shown in the Chats list: featured users (plus users explicitly included in `folder`).
    func visibleUsers(for folder: ChatFolder?) -> [ScopedFleetUser] {
        guard let folder else { return featuredUsers }
        var out: [ScopedFleetUser] = []
        var seen: Set<String> = []
        for entry in featuredUsers {
            let cand = ChatFolderCandidate(
                folderKey: "user:\(entry.node):\(entry.user.petname)",
                type: .users, agentFolderKey: nil, source: entry.node, project: nil,
                label: entry.user.displayName, subtitle: entry.node
            )
            if folder.matches(cand), seen.insert(entry.id).inserted { out.append(entry) }
        }
        let explicitlyTyped = folder.include_types.contains(ChatFolderItemType.users.rawValue)
        for entry in users where seen.insert(entry.id).inserted {
            let key = "user:\(entry.node):\(entry.user.petname)"
            guard explicitlyTyped || folder.include_items.contains(key) else { continue }
            let cand = ChatFolderCandidate(
                folderKey: key, type: .users, agentFolderKey: nil, source: entry.node, project: nil,
                label: entry.user.displayName, subtitle: entry.node
            )
            if folder.matches(cand) { out.append(entry) }
        }
        return out
    }

    /// Base sidebar agent pool: per node, uses `featured_agents` when configured; otherwise falls
    /// back to starred agents on that node (or all runnable agents on that node if none are starred).
    var sidebarAgents: [ChatAgent] {
        var featuredNodes = Set(featuredAgents.map(\.node))
        // Also treat any node whose config explicitly has `seen_find_agent == true` and non-empty featured_agents.
        var out: [ChatAgent] = featuredAgents
        var seen = Set(out.map(\.id))

        let nodesWithAgents = Array(Set(agents.map(\.node))).sorted()
        for node in nodesWithAgents where !featuredNodes.contains(node) {
            let onNode = agents.filter { $0.node == node }
            let starred = onNode.filter(\.starred)
            let chosen = starred.isEmpty ? onNode : starred
            for agent in chosen where seen.insert(agent.id).inserted {
                out.append(agent)
            }
            featuredNodes.insert(node)
        }
        return out
    }

    func isPinned(agent: ChatAgent) -> Bool {
        pinnedAgentIDs.contains(agent.id)
    }

    func togglePin(agent: ChatAgent) {
        if let idx = pinnedAgentIDs.firstIndex(of: agent.id) {
            pinnedAgentIDs.remove(at: idx)
        } else {
            pinnedAgentIDs.insert(agent.id, at: 0)
        }
        UserDefaults.standard.set(pinnedAgentIDs, forKey: "chat.pinnedAgents")
    }

    func agent(node: String, name: String) -> ChatAgent? {
        agents.first { $0.node == node && $0.name == name }
            ?? featuredAgents.first { $0.node == node && $0.name == name }
    }

    /// Agent rows shown in the Chats list: `sidebarAgents` (plus any agent explicitly included or
    /// matched by type/source rules inside `folder`), with pinned agents sorted to the top.
    func visibleAgents(for folder: ChatFolder?) -> [ChatAgent] {
        let base = sidebarAgents
        var out: [ChatAgent]
        if let folder {
            out = []
            var seen: Set<String> = []
            for agent in base {
                if folder.matches(folderCandidate(for: agent)), seen.insert(agent.id).inserted {
                    out.append(agent)
                }
            }
            let allowsAgentsByType = folder.include_types.contains(ChatFolderItemType.agents.rawValue)
            for agent in agents where seen.insert(agent.id).inserted {
                let key = "agent:\(agent.node):\(agent.name)"
                let explicitlyIncluded = folder.include_items.contains(key)
                guard explicitlyIncluded || allowsAgentsByType else { continue }
                if folder.matches(folderCandidate(for: agent)) {
                    out.append(agent)
                }
            }
        } else {
            out = base
        }
        guard !pinnedAgentIDs.isEmpty else { return out }
        let order = Dictionary(uniqueKeysWithValues: pinnedAgentIDs.enumerated().map { ($1, $0) })
        return out.sorted { lhs, rhs in
            switch (order[lhs.id], order[rhs.id]) {
            case let (a?, b?): return a < b
            case (_?, nil): return true
            case (nil, _?): return false
            case (nil, nil): return false
            }
        }
    }

    /// Total count of items shown inside `folder` (agents + rooms + people + chats).
    func folderCount(_ folder: ChatFolder) -> Int {
        let matchedAgents = visibleAgents(for: folder)
        let matchedChats = chats.filter { matchesFolder(folder, chat: $0) }
        return matchedAgents.count + matchingRooms(for: folder).count
            + visibleUsers(for: folder).count + matchedChats.count
    }

    func findChat(node: String, runID: String) -> Chat? {
        chats.first { $0.node == node && $0.runID == runID }
            ?? chats.first { $0.runID == runID }
    }

    @discardableResult
    func ignoreAwait(_ pending: PendingAwait) async -> String? {
        do {
            _ = try await NodeAPI(node: pending.node).ignoreAwait(
                agent: pending.agent, run: pending.runID, id: pending.item.id)
        } catch {
            return error.localizedDescription
        }
        await refresh(pending.node)
        return nil
    }

    private static func loadLocalFolders() -> [ChatFolder] {
        guard let data = UserDefaults.standard.data(forKey: "chat.localFolders"),
              let decoded = try? JSONDecoder().decode([ChatFolder].self, from: data)
        else { return [] }
        return decoded
    }

    private static func saveLocalFolders(_ folders: [ChatFolder]) {
        if let data = try? JSONEncoder().encode(folders) {
            UserDefaults.standard.set(data, forKey: "chat.localFolders")
        }
    }

    func refresh(_ node: String) async {
        do {
            let threads = try await NodeAPI(node: node).chats()
            var chats: [Chat] = []
            chats.reserveCapacity(threads.count)
            for thread in threads {
                let active = thread.lastActivity > 0 ? thread.lastActivity : thread.startedAt
                if let project = thread.agentProject, !project.isEmpty {
                    agentProjects["\(node)/\(thread.agentName)"] = project
                }
                chats.append(Chat(
                    node: node, agent: thread.agentName, runID: thread.runID,
                    title: Self.title(thread),
                    lastActivity: Date(timeIntervalSince1970: Double(active) / 1000),
                    running: thread.running, pinned: thread.starred, asking: thread.asking,
                    awaits: thread.awaits, launchedBy: thread.launchedBy,
                    project: thread.agentProject ?? agentProjects["\(node)/\(thread.agentName)"]))
            }
            byNode[node] = chats
            failures[node] = nil
            answered.insert(node)
            EventLog.shared.succeeded(node, "Chats")
        } catch {
            failures[node] = error.localizedDescription
            EventLog.shared.failed(node, "Chats", error.localizedDescription)
        }
        publish()
    }

    private func publish() {
        // The control panel's own order (`app-chat-sidebar.ts`, `sorted`): what needs its person
        // first, then what is running, then what is waiting, then the starred — and only inside
        // each of those, newest first. Sorting on time alone buried a question asked an hour ago
        // under every run that had moved since.
        chats = byNode.values.joined().sorted {
            $0.activity != $1.activity ? $0.activity < $1.activity : $0.lastActivity > $1.lastActivity
        }
    }

    /// What a chat is called: its title, else how it opened — with `[[adi:...]]` tokens cleaned.
    private static func title(_ thread: ActiveThreadDTO) -> String {
        if let raw = thread.title?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let cleaned = AdiRef.cleanPlainText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty { return cleaned }
        }
        let opening = AdiRef.cleanPlainText(thread.message).trimmingCharacters(in: .whitespacesAndNewlines)
        return opening.isEmpty ? "Untitled chat" : String(opening.prefix(120))
    }

    // MARK: row actions

    /// Run a change on a chat's node and re-read that node. Returns the error to show, if any.
    @discardableResult
    func apply(_ chat: Chat, _ change: (NodeAPI) async throws -> Void) async -> String? {
        do {
            try await change(NodeAPI(node: chat.node))
        } catch {
            return error.localizedDescription
        }
        await refresh(chat.node)
        return nil
    }
}

/// One open conversation: its turns, kept fresh by polling, and everything that can be done to it.
@MainActor
@Observable
final class ChatThread {
    let node: String
    let agent: String
    /// `nil` until the first message is sent — a new chat has no run yet.
    private(set) var runID: String?

    private(set) var turns: [Turn] = []
    private(set) var totalTurns = 0
    private(set) var running = false
    private(set) var ask: Ask?
    private(set) var awaits: [AgentAwait] = []
    private(set) var cwd: String?
    private(set) var loaded = false
    private(set) var sending = false
    /// Why the last read failed. A failed poll does not clear the transcript: what was read is
    /// still true, and the next poll usually succeeds.
    var failure: String?
    /// Why the last thing asked for here was not done: a message sent, a stop, an answer. It stays
    /// until something is asked for again. In `failure` the next good read would clear it, seconds
    /// later and before anybody had read it.
    private(set) var writeFailure: String?

    /// The expanded tool calls, keyed by `turn/from`. Absent means collapsed.
    private(set) var expanded: [String: [Step]] = [:]
    private(set) var expanding: Set<String> = []

    private var limit = NodeAPI.page
    private var api: NodeAPI { NodeAPI(node: node) }

    init(node: String, agent: String, runID: String?) {
        self.node = node
        self.agent = agent
        self.runID = runID
        loaded = runID == nil
    }

    var hasEarlier: Bool { turns.count < totalTurns }
    /// Whether anything is still moving, which is what sets the polling pace.
    var live: Bool { running || turns.contains { $0.pending || $0.queued } }

    /// Poll until the view goes away. Once a second while the agent is working, every five
    /// otherwise — the panel's own web client keeps the same two paces.
    func follow() async {
        while !Task.isCancelled {
            if runID != nil, !sending { await read() }
            try? await Task.sleep(for: .seconds(live ? 1 : 5))
        }
    }

    private func read() async {
        guard let runID else { return }
        do {
            take(try await api.peek(agent: agent, run: runID, limit: limit))
            if failure != nil { failure = nil }
        } catch is CancellationError {
        } catch let error as URLError where error.code == .cancelled {
        } catch {
            failure = error.localizedDescription
        }
    }

    private func take(_ peek: Peek) {
        // Assigned only when different: every assignment redraws the transcript, and an idle chat
        // is read every five seconds for as long as it is open.
        if turns != peek.turns { turns = peek.turns }
        if totalTurns != peek.totalTurns { totalTurns = peek.totalTurns }
        if running != peek.running { running = peek.running }
        if ask != peek.ask { ask = peek.ask }
        if awaits != peek.awaits { awaits = peek.awaits }
        if cwd != peek.cwd { cwd = peek.cwd }
        loaded = true
        refreshRunningCalls()
    }

    /// Upload an image attachment to this thread's node, returning the attachment handle.
    func uploadImage(_ data: Data, filename: String, mediaType: String) async throws -> ChatAttachment {
        try await api.uploadAttachment(data: data, filename: filename, mediaType: mediaType)
    }

    /// Send a message: the first one starts the run, every later one is a reply. While an answer
    /// is in flight the node queues it, and it comes back as a turn marked `queued`.
    func send(_ text: String, attachments: [String] = []) async -> Bool {
        let message = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (!message.isEmpty || !attachments.isEmpty), !sending else { return false }
        sending = true
        defer { sending = false }
        writeFailure = nil
        do {
            if let runID {
                take(try await api.reply(
                    agent: agent, run: runID, message: message, attachments: attachments, limit: limit))
            } else {
                let started = try await api.start(agent: agent, message: message, attachments: attachments)
                guard !started.runID.isEmpty else {
                    writeFailure = "\(agent) runs in a terminal, so it has no chat to open here."
                    return false
                }
                runID = started.runID
                running = true
                await read()
            }
            failure = nil
            return true
        } catch {
            writeFailure = error.localizedDescription
            return false
        }
    }

    /// What the composer holds once `message` was not sent: the message again, above whatever has
    /// been typed since. It is for the person to send again, never for the app: after a timeout the
    /// machine may have the message already. If it was a reply, the next read shows it. A chat's first
    /// message has no run to read yet, so a chat that did start is only in the list of chats.
    static func putBack(_ message: String, above draft: String) -> String {
        [message, draft]
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .joined(separator: "\n\n")
    }

    func stop() async {
        guard let runID else { return }
        writeFailure = nil
        do {
            try await api.stop(agent: agent, run: runID)
            await read()
        } catch {
            writeFailure = error.localizedDescription
        }
    }

    func answer(_ ask: Ask, replies: [String]) async {
        guard let runID else { return }
        writeFailure = nil
        do {
            take(try await api.answer(agent: agent, run: runID, ask: ask.id, replies: replies, limit: limit))
        } catch {
            writeFailure = error.localizedDescription
        }
    }

    func ignoreAwait(_ id: String) async {
        guard let runID else { return }
        writeFailure = nil
        do {
            awaits = try await api.ignoreAwait(agent: agent, run: runID, id: id)
        } catch {
            writeFailure = error.localizedDescription
        }
    }

    func approveAdiReport(_ id: String) async {
        guard let runID else { return }
        writeFailure = nil
        do {
            try await api.approveAdiReport(agent: agent, run: runID, id: id)
            await read()
        } catch {
            writeFailure = error.localizedDescription
        }
    }

    func declineAdiReport(_ id: String) async {
        guard let runID else { return }
        writeFailure = nil
        do {
            try await api.declineAdiReport(agent: agent, run: runID, id: id)
            await read()
        } catch {
            writeFailure = error.localizedDescription
        }
    }

    /// Take a queued message back. `index` is its position among the queued turns.
    func unqueue(_ turn: Turn) async {
        guard let runID, let index = turns.filter(\.queued).firstIndex(of: turn) else { return }
        writeFailure = nil
        do {
            take(try await api.unqueue(agent: agent, run: runID, index: index, limit: limit))
        } catch {
            writeFailure = error.localizedDescription
        }
    }

    func loadEarlier() async {
        limit += NodeAPI.page
        await read()
    }

    // MARK: folded tool calls

    static func key(turn: Int, from: Int) -> String { "\(turn)/\(from)" }

    func toggle(turn: Int, from: Int, to: Int) async {
        let key = Self.key(turn: turn, from: from)
        if expanded[key] != nil {
            expanded[key] = nil
            return
        }
        guard let runID, !expanding.contains(key) else { return }
        expanding.insert(key)
        defer { expanding.remove(key) }
        writeFailure = nil
        do {
            expanded[key] = try await api.steps(agent: agent, run: runID, turn: turn, from: from, to: to)
        } catch {
            writeFailure = error.localizedDescription
        }
    }

    /// An open group whose calls are still running has to be re-read: its steps grow, and `to` on
    /// the folded step moves with them.
    private func refreshRunningCalls() {
        guard let runID, !expanded.isEmpty else { return }
        for turn in turns where turn.pending {
            for case let .calls(from, to, _, _, _, .running) in turn.steps {
                let key = Self.key(turn: turn.seq, from: from)
                guard expanded[key] != nil else { continue }
                Task {
                    if let steps = try? await api.steps(
                        agent: agent, run: runID, turn: turn.seq, from: from, to: to),
                        expanded[key] != nil, expanded[key] != steps
                    {
                        expanded[key] = steps
                    }
                }
            }
        }
    }
}
