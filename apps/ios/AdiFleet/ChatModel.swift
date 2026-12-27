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
    let starred: Bool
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
        case starred
        case idle

        static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
    }

    var activity: Activity {
        if asking { return .asking }
        if running { return .running }
        if awaiting { return .awaiting }
        return starred ? .starred : .idle
    }
}

/// An agent a new conversation can be started with.
struct ChatAgent: Identifiable, Hashable {
    let node: String
    let name: String
    let project: String?
    /// Starred on its machine, by whoever runs that machine — for everybody.
    let starred: Bool

    var id: String { "\(node)/\(name)" }
}

/// Every conversation on every paired node.
///
/// Each node is asked on its own and answers on its own, for the reason the fleet list does the
/// same: they are independent machines, and one that is asleep must not blank the chats of the two
/// that are awake.
/// Which conversations the list shows — the control panel's own four choices, in its own words.
enum ChatFilter: String, CaseIterable, Identifiable {
    case all, starred, mine, me

    var id: String { rawValue }

    var label: String {
        switch self {
        case .all: "All sessions"
        case .starred: "Only starred"
        case .mine: "Only started by any user"
        case .me: "Only started by me"
        }
    }
}

@MainActor
@Observable
final class ChatStore {
    /// Started by *me*, by default: on a shared machine or fleet where other people and agents
    /// launch runs, only this person's own sessions belong in the default inbox.
    var filter: ChatFilter = ChatFilter(rawValue: UserDefaults.standard.string(forKey: "chat.filter") ?? "") ?? .me {
        didSet { UserDefaults.standard.set(filter.rawValue, forKey: "chat.filter") }
    }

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
    /// Raw server user configs per node (for saving folder edits back cleanly).
    private var serverConfigs: [String: UserConfigDTO] = [:]
    /// Cached project per `node/agent` so folder project rules match chats.
    private var agentProjects: [String: String] = [:]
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
    /// Every agent a chat can be started with, starred first and then by name — the order the
    /// control panel's own picker lists them in.
    private(set) var agents: [ChatAgent] = []
    /// Why a node's agents could not be read, by petname.
    private(set) var agentFailures: [String: String] = [:]
    /// The agents this phone's owner took the star off **for themselves**, by `ChatAgent.id`.
    ///
    /// A star belongs to the machine and is the same for everyone paired with it; this is the
    /// personal half, the same one the panel's web UI keeps in the browser. It never leaves the
    /// phone and changes nothing on the node.
    private(set) var unstarred: Set<String> = Set(UserDefaults.standard.stringArray(forKey: "chat.unstarred") ?? [])

    /// Take the star off an agent for this phone only, or put it back.
    func setUnstarred(_ agent: ChatAgent, _ off: Bool) {
        if off { unstarred.insert(agent.id) } else { unstarred.remove(agent.id) }
        UserDefaults.standard.set(unstarred.sorted(), forKey: "chat.unstarred")
    }

    private var agentsByNode: [String: [ChatAgent]] = [:]

    /// Ask every node for its agents. Separate from the chat listing because it is only wanted
    /// when a new chat is being started, and is the slower of the two on a machine with many.
    func refreshAgents(_ nodes: [Node]) async {
        let known = Set(nodes.map(\.petname))
        for gone in agentsByNode.keys where !known.contains(gone) { agentsByNode[gone] = nil }
        agentFailures = agentFailures.filter { known.contains($0.key) }
        await withTaskGroup(of: Void.self) { group in
            for node in nodes {
                group.addTask { @MainActor in
                    do {
                        // One that lives in a terminal has no transcript to chat in, and one that
                        // cannot run has nothing to start.
                        let loaded = try await NodeAPI(node: node.petname).agents()
                        for info in loaded {
                            if let project = info.project, !project.isEmpty {
                                self.agentProjects["\(node.petname)/\(info.name)"] = project
                            }
                        }
                        self.agentsByNode[node.petname] = loaded
                            .filter { $0.runnable && !$0.interactive }
                            .map { ChatAgent(node: node.petname, name: $0.name, project: $0.project, starred: $0.starred) }
                        self.agentFailures[node.petname] = nil
                        EventLog.shared.succeeded(node.petname, "Agents")
                    } catch {
                        self.agentFailures[node.petname] = error.localizedDescription
                        EventLog.shared.failed(node.petname, "Agents", error.localizedDescription)
                    }
                    self.agents = self.agentsByNode.values.joined().sorted {
                        $0.starred != $1.starred
                            ? $0.starred
                            : $0.name.localizedStandardCompare($1.name) == .orderedAscending
                    }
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
        let known = Set(nodes.map(\.petname))
        for gone in byNode.keys where !known.contains(gone) { byNode[gone] = nil }
        failures = failures.filter { known.contains($0.key) }
        answered.formIntersection(known)
        await withTaskGroup(of: Void.self) { group in
            for node in nodes {
                group.addTask { @MainActor in await self.refresh(node.petname) }
            }
        }
        publish()
        Task { await refreshFolders(nodes) }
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

    private func rebuildFolders(nodes: [Node]) {
        var merged: [ChatFolder] = []
        var seen: Set<String> = []
        for node in nodes {
            guard let cfg = serverConfigs[node.petname] else { continue }
            for var folder in cfg.chat_folders {
                guard !folder.id.isEmpty, seen.insert(folder.id).inserted else { continue }
                // A folder stored on `node` with `"local"` means `node` itself on a multi-node viewer.
                folder.include_sources = folder.include_sources.map { $0 == "local" ? node.petname : $0 }
                merged.append(folder)
            }
        }
        for local in Self.loadLocalFolders() where seen.insert(local.id).inserted {
            merged.append(local)
        }
        folders = merged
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
        if let firstNode = nodes.first?.petname {
            var cfg = serverConfigs[firstNode] ?? UserConfigDTO()
            var wireFolder = folder
            wireFolder.include_sources = wireFolder.include_sources.map { $0 == firstNode ? "local" : $0 }
            if let idx = cfg.chat_folders.firstIndex(where: { $0.id == wireFolder.id }) {
                cfg.chat_folders[idx] = wireFolder
            } else {
                cfg.chat_folders.append(wireFolder)
            }
            if let saved = try? await NodeAPI(node: firstNode).saveUserConfig(cfg) {
                serverConfigs[firstNode] = saved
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

    /// Whether `chat` belongs in `folder`, mirroring `apps/primary-ui/frontend/src/lib/chat-folders.ts`.
    func matchesFolder(_ folder: ChatFolder, chat: Chat) -> Bool {
        let agentKeys = ["agent:\(chat.agent)", "agent:\(chat.node):\(chat.agent)"]
        let threadKeys = [
            "thread:\(chat.node):\(chat.agent):\(chat.runID)",
            "thread::\(chat.agent):\(chat.runID)",
            "pinned:\(chat.node):\(chat.agent):\(chat.runID)",
            "pinned::\(chat.agent):\(chat.runID)",
        ]
        for key in threadKeys where folder.exclude_items.contains(key) { return false }
        for key in agentKeys where folder.exclude_items.contains(key) { return false }
        for key in threadKeys where folder.include_items.contains(key) { return true }
        for key in agentKeys where folder.include_items.contains(key) { return true }

        let hasType = !folder.include_types.isEmpty
        let hasSource = !folder.include_sources.isEmpty
        let hasProject = !folder.include_projects.isEmpty
        guard hasType || hasSource || hasProject else { return false }

        if hasType {
            let allowsThreads = folder.include_types.contains("threads")
                || folder.include_types.contains("agents")
                || (chat.starred && folder.include_types.contains("pinned"))
            if !allowsThreads { return false }
        }
        if hasSource {
            if !folder.include_sources.contains(chat.node) { return false }
        }
        if hasProject {
            guard let project = chat.project ?? agentProjects["\(chat.node)/\(chat.agent)"],
                  folder.include_projects.contains(project)
            else { return false }
        }
        return true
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
            let asked = filter
            let all = try await NodeAPI(node: node).chats(filter: asked)
            // The filter changed while this was in flight: the answer is to a question nobody is
            // asking any more, and the read the change started is already on its way.
            guard asked == filter else { return }
            var chats: [Chat] = []
            for agent in all.agents {
                for run in agent.runs {
                    let active = run.lastActivity > 0 ? run.lastActivity : run.startedAt
                    chats.append(Chat(
                        node: node, agent: agent.name, runID: run.runID,
                        title: Self.title(run),
                        lastActivity: Date(timeIntervalSince1970: Double(active) / 1000),
                        running: run.running, starred: run.starred, asking: run.asking,
                        awaits: run.awaits, launchedBy: run.launchedBy,
                        project: agentProjects["\(node)/\(agent.name)"]))
                }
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
    private static func title(_ run: RunInfo) -> String {
        if let raw = run.title?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let cleaned = AdiRef.cleanPlainText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty { return cleaned }
        }
        let opening = AdiRef.cleanPlainText(run.message).trimmingCharacters(in: .whitespacesAndNewlines)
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

    /// Send a message: the first one starts the run, every later one is a reply. While an answer
    /// is in flight the node queues it, and it comes back as a turn marked `queued`.
    func send(_ text: String) async -> Bool {
        let message = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty, !sending else { return false }
        sending = true
        defer { sending = false }
        writeFailure = nil
        do {
            if let runID {
                take(try await api.reply(agent: agent, run: runID, message: message, limit: limit))
            } else {
                let started = try await api.start(agent: agent, message: message)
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
