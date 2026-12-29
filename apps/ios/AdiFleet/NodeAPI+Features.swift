import Foundation

// MARK: - User config & chat folders (dirs)

extension NodeAPI {
    func userConfig() async throws -> UserConfigDTO {
        try await get("/api/user/me/config")
    }

    func saveUserConfig(_ config: UserConfigDTO) async throws -> UserConfigDTO {
        let data = try JSONEncoder().encode(config)
        let dict = (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        return try await post("/api/user/me/config", dict)
    }

    /// Registered projects on this node (GraphQL).
    func projects() async throws -> [ProjectDTO] {
        struct DataReply: Decodable { let projects: [ProjectDTO] }
        let query = """
            query Projects {
              projects { id name archivedAt }
            }
            """
        let reply: DataReply = try await graphql(query)
        return reply.projects.filter { $0.archivedAt == nil }
    }

    /// Multi-agent and group custom chat rooms on this node.
    func customChats() async throws -> [CustomChatSummaryDTO] {
        struct Reply: Decodable { let rooms: [CustomChatSummaryDTO] }
        let reply: Reply = try await get("/api/custom-chats")
        return reply.rooms.filter { !$0.hidden }
    }

    /// Paired fleet peers / users known to this node (requires `fleet:read`).
    func fleetUsers() async throws -> [FleetUserDTO] {
        struct Reply: Decodable { let nodes: [FleetUserDTO] }
        let reply: Reply = try await get("/api/fleet")
        return reply.nodes
    }
}

struct ProjectDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let name: String
    let archivedAt: UInt64?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        name = c.value(.name, or: id)
        archivedAt = c.optional(.archivedAt)
    }

    enum CodingKeys: String, CodingKey { case id, name, archivedAt }
}

struct CustomChatSummaryDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let title: String
    let participantLabels: [String]
    let hidden: Bool

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        title = c.value(.title, or: "")
        let participants: [Participant] = c.value(.participants, or: [])
        participantLabels = participants.map(\.label).filter { !$0.isEmpty }
        hidden = c.value(.hidden, or: false)
    }

    private struct Participant: Decodable {
        let label: String
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            label = c.value(.label, or: c.value(.id, or: ""))
        }
        enum CodingKeys: String, CodingKey { case id, label }
    }

    enum CodingKeys: String, CodingKey { case id, title, participants, hidden }
}

struct FleetUserDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let petname: String
    let nickname: String
    let active: Bool
    let role: String

    var id: String { petname }
    var displayName: String {
        let trimmed = nickname.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? petname : trimmed
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        petname = c.value(.petname, or: "")
        nickname = c.value(.nickname, or: petname)
        active = c.value(.active, or: false)
        role = c.value(.role, or: "member")
    }

    enum CodingKeys: String, CodingKey { case petname, nickname, active, role }
}

struct UserConfigDTO: Codable, Equatable, Sendable {
    var featured_agents: [String]
    var featured_users: [String]
    var seen_find_agent: Bool
    var chat_folders: [ChatFolder]

    init(
        featured_agents: [String] = [],
        featured_users: [String] = [],
        seen_find_agent: Bool = false,
        chat_folders: [ChatFolder] = []
    ) {
        self.featured_agents = featured_agents
        self.featured_users = featured_users
        self.seen_find_agent = seen_find_agent
        self.chat_folders = chat_folders
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        featured_agents = c.value(.featured_agents, or: [])
        featured_users = c.value(.featured_users, or: [])
        seen_find_agent = c.value(.seen_find_agent, or: false)
        chat_folders = c.value(.chat_folders, or: [])
    }

    enum CodingKeys: String, CodingKey {
        case featured_agents, featured_users, seen_find_agent, chat_folders
    }
}

/// One chat folder/dir from `/api/user/me/config`.
struct ChatFolder: Codable, Equatable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var icon: String?
    var include_types: [String]
    var include_sources: [String]
    var include_projects: [String]
    var include_items: [String]
    var exclude_items: [String]
    var order: [String]

    init(
        id: String,
        name: String,
        icon: String? = "folder",
        include_types: [String] = [],
        include_sources: [String] = [],
        include_projects: [String] = [],
        include_items: [String] = [],
        exclude_items: [String] = [],
        order: [String] = []
    ) {
        self.id = id
        self.name = name
        self.icon = icon
        self.include_types = include_types
        self.include_sources = include_sources
        self.include_projects = include_projects
        self.include_items = include_items
        self.exclude_items = exclude_items
        self.order = order
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        name = c.value(.name, or: "")
        icon = c.optional(.icon)
        include_types = c.value(.include_types, or: [])
        include_sources = c.value(.include_sources, or: [])
        include_projects = c.value(.include_projects, or: [])
        include_items = c.value(.include_items, or: [])
        exclude_items = c.value(.exclude_items, or: [])
        order = c.value(.order, or: [])
    }

    enum CodingKeys: String, CodingKey {
        case id, name, icon, include_types, include_sources, include_projects,
             include_items, exclude_items, order
    }

    var lucideIcon: Lucide {
        switch icon?.lowercased() {
        case "bot": .bot
        case "users": .users
        case "briefcase": .briefcase
        case "code": .code
        case "flame": .flame
        case "star": .star
        case "server": .server
        case "layers": .layers
        case "bookmark": .bookmark
        default: .folder
        }
    }

    /// All 10 icon keys supported by desktop (`CHAT_FOLDER_ICON_KEYS`).
    static let iconOptions = [
        "folder", "bot", "users", "briefcase", "code", "flame", "star", "server", "layers", "bookmark",
    ]
}

/// The five chat item types supported by desktop chat folders (`CHAT_FOLDER_TYPE_OPTIONS`).
enum ChatFolderItemType: String, CaseIterable, Identifiable, Sendable {
    case agents
    case rooms
    case users
    case pinned
    case threads

    var id: String { rawValue }

    var label: String {
        switch self {
        case .agents: "Agents"
        case .rooms: "Custom chats"
        case .users: "People"
        case .pinned: "Pinned chats"
        case .threads: "Recent threads"
        }
    }

    var icon: Lucide {
        switch self {
        case .agents: .bot
        case .rooms: .users
        case .users: .user
        case .pinned: .pin
        case .threads: .messageSquare
        }
    }
}

/// One candidate item evaluated against a `ChatFolder` (mirrors `ChatFolderMatchCandidate`).
struct ChatFolderCandidate: Identifiable, Hashable, Sendable {
    /// Canonical key in multi-node space:
    /// `agent:<node>:<name>`, `custom:<node>:<id>`, `user:<node>:<petname>`,
    /// `pinned:<node>:<agent>:<runID>`, or `thread:<node>:<agent>:<runID>`.
    let folderKey: String
    let type: ChatFolderItemType
    let agentFolderKey: String?
    let source: String
    let project: String?
    let label: String
    let subtitle: String

    var id: String { folderKey }
}

extension ChatFolder {
    /// Whether `item` matches this folder's rule filters alone (`include_types`, `include_sources`, `include_projects`).
    func matchesRules(_ item: ChatFolderCandidate) -> Bool {
        let hasType = !include_types.isEmpty
        let hasSource = !include_sources.isEmpty
        let hasProject = !include_projects.isEmpty
        guard hasType || hasSource || hasProject else { return false }

        if hasType, !include_types.contains(item.type.rawValue) { return false }
        if hasSource, !include_sources.contains(item.source) { return false }
        if hasProject {
            guard let project = item.project?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !project.isEmpty,
                  include_projects.contains(project)
            else { return false }
        }
        return true
    }

    /// Whether `item` belongs in this folder after exclusions, manual includes, and rules.
    /// Mirrors `matchesChatFolder` in `apps/primary-ui/frontend/src/lib/chat-folders.ts`.
    func matches(_ item: ChatFolderCandidate) -> Bool {
        if exclude_items.contains(item.folderKey) { return false }
        if include_items.contains(item.folderKey) { return true }
        if let agentKey = item.agentFolderKey {
            if exclude_items.contains(agentKey) { return false }
            if include_items.contains(agentKey) { return true }
        }
        if matchesRules(item) { return true }
        if let agentKey = item.agentFolderKey, item.type == .threads {
            let asAgent = ChatFolderCandidate(
                folderKey: agentKey,
                type: .agents,
                agentFolderKey: nil,
                source: item.source,
                project: item.project,
                label: item.label,
                subtitle: item.subtitle
            )
            if matchesRules(asAgent) { return true }
        }
        return false
    }

    /// Toggle `item` in/out of this folder while preserving rule-based membership semantics.
    /// Mirrors `setItemInChatFolder` in `apps/primary-ui/frontend/src/lib/chat-folders.ts`.
    func setting(_ item: ChatFolderCandidate, included: Bool) -> ChatFolder {
        var copy = self
        let key = item.folderKey
        let byRule = matchesRules(item)
        if included {
            copy.exclude_items.removeAll { $0 == key }
            if !byRule, !copy.include_items.contains(key) {
                copy.include_items.append(key)
            }
        } else {
            copy.include_items.removeAll { $0 == key }
            if byRule, !copy.exclude_items.contains(key) {
                copy.exclude_items.append(key)
            }
        }
        return copy
    }

    /// Normalize a folder loaded from `ownerNode`'s `/api/user/me/config` into multi-node space.
    func normalizedFromNode(_ ownerNode: String) -> ChatFolder {
        var copy = self
        copy.include_sources = include_sources.map { $0 == "local" ? ownerNode : $0 }
        copy.include_items = include_items.map { Self.qualifyItemKey($0, ownerNode: ownerNode) }
        copy.exclude_items = exclude_items.map { Self.qualifyItemKey($0, ownerNode: ownerNode) }
        return copy
    }

    /// Convert a folder from multi-node space back into `ownerNode`'s native `/api/user/me/config` form.
    func serializedForNode(_ ownerNode: String) -> ChatFolder {
        var copy = self
        copy.include_sources = include_sources.map { $0 == ownerNode ? "local" : $0 }
        copy.include_items = include_items.map { Self.unqualifyItemKey($0, ownerNode: ownerNode) }
        copy.exclude_items = exclude_items.map { Self.unqualifyItemKey($0, ownerNode: ownerNode) }
        return copy
    }

    private static func qualifyItemKey(_ key: String, ownerNode: String) -> String {
        if key.hasPrefix("agent:") {
            let rest = String(key.dropFirst("agent:".count))
            return rest.contains(":") ? key : "agent:\(ownerNode):\(rest)"
        }
        if key.hasPrefix("user:") {
            let rest = String(key.dropFirst("user:".count))
            return rest.contains(":") ? key : "user:\(ownerNode):\(rest)"
        }
        if key.hasPrefix("custom:") {
            let rest = String(key.dropFirst("custom:".count))
            return rest.contains(":") ? key : "custom:\(ownerNode):\(rest)"
        }
        if key.hasPrefix("pinned::") {
            return "pinned:\(ownerNode):" + key.dropFirst("pinned::".count)
        }
        if key.hasPrefix("thread::") {
            return "thread:\(ownerNode):" + key.dropFirst("thread::".count)
        }
        return key
    }

    private static func unqualifyItemKey(_ key: String, ownerNode: String) -> String {
        if key.hasPrefix("agent:\(ownerNode):") {
            return "agent:" + key.dropFirst("agent:\(ownerNode):".count)
        }
        if key.hasPrefix("user:\(ownerNode):") {
            return "user:" + key.dropFirst("user:\(ownerNode):".count)
        }
        if key.hasPrefix("custom:\(ownerNode):") {
            return "custom:" + key.dropFirst("custom:\(ownerNode):".count)
        }
        if key.hasPrefix("pinned:\(ownerNode):") {
            return "pinned::" + key.dropFirst("pinned:\(ownerNode):".count)
        }
        if key.hasPrefix("thread:\(ownerNode):") {
            return "thread::" + key.dropFirst("thread:\(ownerNode):".count)
        }
        return key
    }
}

// MARK: - Tasks API (GraphQL)

extension NodeAPI {
    private static let taskListFields = """
        id title status effective project cwd parent tag assignee
        childrenTotal childrenOpen createdAt updatedAt giveUpReason workflowRun
        """

    /// Fetch the task tree (without heavy markdown bodies) and linked conversation counts in one query.
    func tasksWorkspace() async throws -> TasksWorkspaceDTO {
        let query = """
            query TasksWorkspace {
              tasks { \(Self.taskListFields) }
              taskConversations { taskId count runningAgents }
            }
            """
        return try await graphql(query)
    }

    /// Fetch one task (including its full markdown `details`) alongside its linked chats, activity, and comments.
    func taskWithDetail(id: String) async throws -> TaskWithDetailDTO {
        let query = """
            query TaskWithDetail($id: String!) {
              task(id: $id) { \(Self.taskListFields) details }
              taskDetail(id: $id) {
                id
                conversations { agent runId title preview turnCount lastActivity running }
                activity { kind what at relatedTaskId agent runId }
                comments { id taskId author body createdAt }
              }
            }
            """
        return try await graphql(query, variables: ["id": id])
    }

    func createTask(
        title: String,
        details: String? = nil,
        project: String? = nil,
        tag: String? = nil,
        parent: String? = nil,
        assignee: String? = nil
    ) async throws {
        var input: [String: Any] = ["title": title]
        if let details, !details.isEmpty { input["details"] = details }
        if let project, !project.isEmpty { input["project"] = project }
        if let tag, !tag.isEmpty { input["tag"] = tag }
        if let parent, !parent.isEmpty { input["parent"] = parent }
        if let assignee, !assignee.isEmpty { input["assignee"] = assignee }
        let query = """
            mutation CreateTask($input: CreateTaskInput!) {
              createTask(input: $input) { id }
            }
            """
        let _: Ignored = try await graphql(query, variables: ["input": input])
    }

    func completeTask(id: String) async throws {
        let query = """
            mutation CompleteTask($id: String!) {
              completeTask(id: $id) { id }
            }
            """
        let _: Ignored = try await graphql(query, variables: ["id": id])
    }

    func reopenTask(id: String) async throws {
        let query = """
            mutation ReopenTask($id: String!) {
              reopenTask(id: $id) { id }
            }
            """
        let _: Ignored = try await graphql(query, variables: ["id": id])
    }

    func archiveTask(id: String, cascade: Bool = false) async throws {
        let query = """
            mutation ArchiveTask($id: String!, $cascade: Boolean) {
              archiveTask(id: $id, cascade: $cascade) { id }
            }
            """
        let _: Ignored = try await graphql(query, variables: ["id": id, "cascade": cascade])
    }

    func addTaskComment(id: String, body: String) async throws {
        let query = """
            mutation AddTaskComment($id: String!, $body: String!) {
              addTaskComment(id: $id, body: $body) { id }
            }
            """
        let _: Ignored = try await graphql(query, variables: ["id": id, "body": body])
    }
}

struct TasksWorkspaceDTO: Decodable, Sendable {
    let tasks: [TaskDTO]
    let taskConversations: [TaskConversationCountDTO]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tasks = c.value(.tasks, or: [])
        taskConversations = c.value(.taskConversations, or: [])
    }

    enum CodingKeys: String, CodingKey { case tasks, taskConversations }
}

struct TaskConversationCountDTO: Decodable, Equatable, Sendable {
    let taskID: String
    let count: Int
    let runningAgents: [String]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        taskID = c.value(.taskId, or: "")
        count = c.value(.count, or: 0)
        runningAgents = c.value(.runningAgents, or: [])
    }

    enum CodingKeys: String, CodingKey { case taskId, count, runningAgents }
}

struct TaskWithDetailDTO: Decodable, Sendable {
    let task: TaskDTO?
    let taskDetail: TaskDetailDTO
}

struct TaskDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let title: String
    let details: String?
    let status: String
    let effective: String
    let project: String?
    let cwd: String?
    let parent: String?
    let tag: String?
    let assignee: String?
    let childrenTotal: Int
    let childrenOpen: Int
    /// Unix seconds.
    let createdAt: UInt64
    /// Unix seconds.
    let updatedAt: UInt64
    let giveUpReason: String?
    let workflowRun: String?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        title = c.value(.title, or: "")
        details = c.optional(.details)
        status = c.value(.status, or: "open")
        effective = c.value(.effective, or: status)
        project = c.optional(.project)
        cwd = c.optional(.cwd)
        parent = c.optional(.parent)
        tag = c.optional(.tag)
        assignee = c.optional(.assignee)
        childrenTotal = c.value(.childrenTotal, or: 0)
        childrenOpen = c.value(.childrenOpen, or: 0)
        createdAt = c.value(.createdAt, or: 0)
        updatedAt = c.value(.updatedAt, or: 0)
        giveUpReason = c.optional(.giveUpReason)
        workflowRun = c.optional(.workflowRun)
    }

    enum CodingKeys: String, CodingKey {
        case id, title, details, status, effective, project, cwd, parent, tag, assignee,
             childrenTotal, childrenOpen, createdAt, updatedAt, giveUpReason, workflowRun
    }
}

struct TaskDetailDTO: Decodable, Equatable, Sendable {
    let id: String
    let conversations: [TaskConversationDTO]
    let activity: [TaskActivityDTO]
    let comments: [TaskCommentDTO]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        conversations = c.value(.conversations, or: [])
        activity = c.value(.activity, or: [])
        comments = c.value(.comments, or: [])
    }

    enum CodingKeys: String, CodingKey { case id, conversations, activity, comments }
}

struct TaskConversationDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let agent: String
    let runID: String
    let title: String
    let preview: String
    let turnCount: Int
    /// Unix milliseconds.
    let lastActivity: UInt64
    let running: Bool

    var id: String { "\(agent)/\(runID)" }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        agent = c.value(.agent, or: "")
        runID = c.value(.runId, or: "")
        title = c.value(.title, or: "")
        preview = c.value(.preview, or: "")
        turnCount = c.value(.turnCount, or: 0)
        lastActivity = c.value(.lastActivity, or: 0)
        running = c.value(.running, or: false)
    }

    enum CodingKeys: String, CodingKey {
        case agent, runId, title, preview, turnCount, lastActivity, running
    }
}

struct TaskActivityDTO: Decodable, Equatable, Identifiable, Sendable {
    let kind: String
    let what: String
    let at: UInt64
    let relatedTaskID: String?
    let agent: String?
    let runID: String?

    var id: String { "\(at)-\(kind)-\(what.prefix(24))" }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = c.value(.kind, or: "")
        what = c.value(.what, or: "")
        at = c.value(.at, or: 0)
        relatedTaskID = c.optional(.relatedTaskId)
        agent = c.optional(.agent)
        runID = c.optional(.runId)
    }

    enum CodingKeys: String, CodingKey {
        case kind, what, at, relatedTaskId, agent, runId
    }
}

struct TaskCommentDTO: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let taskID: String
    let author: String?
    let body: String
    let createdAt: UInt64

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: UUID().uuidString)
        taskID = c.value(.taskId, or: "")
        author = c.optional(.author)
        body = c.value(.body, or: "")
        createdAt = c.value(.createdAt, or: 0)
    }

    enum CodingKeys: String, CodingKey { case id, taskId, author, body, createdAt }
}

// MARK: - Knowledge API (GraphQL)

extension NodeAPI {
    private static let knowledgeNoteFields =
        "id base title body tags source embedded chunks createdAt updatedAt"

    func knowledgeBases() async throws -> KnowledgeStateDTO {
        struct DataReply: Decodable { let knowledge: KnowledgeStateDTO }
        let query = """
            query Knowledge {
              knowledge {
                model
                bases {
                  id level owner name provider description memory notes embedded stale error createdAt updatedAt
                }
              }
            }
            """
        let reply: DataReply = try await graphql(query)
        return reply.knowledge
    }

    func knowledgeNotes(base: String, limit: Int = 200) async throws -> [KnowledgeNoteDTO] {
        struct DataReply: Decodable { let knowledgeNotes: KnowledgeNotesReply }
        let query = """
            query KnowledgeNotes($base: String!, $limit: Int) {
              knowledgeNotes(base: $base, limit: $limit) {
                base
                notes { \(Self.knowledgeNoteFields) }
              }
            }
            """
        let reply: DataReply = try await graphql(query, variables: ["base": base, "limit": limit])
        return reply.knowledgeNotes.notes
    }

    func knowledgeNote(base: String, id: String) async throws -> KnowledgeNoteDTO {
        struct DataReply: Decodable { let knowledgeNote: KnowledgeNoteDTO? }
        let query = """
            query KnowledgeNote($base: String!, $id: String!) {
              knowledgeNote(base: $base, id: $id) { \(Self.knowledgeNoteFields) }
            }
            """
        let reply: DataReply = try await graphql(query, variables: ["base": base, "id": id])
        guard let note = reply.knowledgeNote else {
            throw Failure(message: "Note \(id) was not found in \(base)")
        }
        return note
    }

    func searchKnowledge(
        query: String,
        bases: [String] = [],
        text: Bool = false,
        limit: Int = 40
    ) async throws -> KnowledgeSearchDTO {
        struct DataReply: Decodable { let searchKnowledge: KnowledgeSearchDTO }
        var input: [String: Any] = ["query": query, "text": text, "limit": limit]
        if !bases.isEmpty { input["bases"] = bases }
        let gql = """
            query SearchKnowledge($input: SearchKnowledgeInput!) {
              searchKnowledge(input: $input) {
                query semantic
                hits { id base title body tags source score chunk updatedAt }
              }
            }
            """
        let reply: DataReply = try await graphql(gql, variables: ["input": input])
        return reply.searchKnowledge
    }

    func addKnowledgeNote(
        base: String,
        title: String,
        body: String,
        tags: [String] = [],
        source: String? = nil
    ) async throws -> KnowledgeNoteDTO {
        struct DataReply: Decodable { let addKnowledgeNote: KnowledgeSavedReply }
        var input: [String: Any] = ["base": base, "title": title, "body": body, "tags": tags]
        if let source, !source.isEmpty { input["source"] = source }
        let query = """
            mutation AddKnowledgeNote($input: AddKnowledgeNoteInput!) {
              addKnowledgeNote(input: $input) {
                note { \(Self.knowledgeNoteFields) }
              }
            }
            """
        let reply: DataReply = try await graphql(query, variables: ["input": input])
        return reply.addKnowledgeNote.note
    }

    func editKnowledgeNote(
        base: String,
        id: String,
        title: String,
        body: String,
        tags: [String]
    ) async throws -> KnowledgeNoteDTO {
        struct DataReply: Decodable { let editKnowledgeNote: KnowledgeSavedReply }
        let query = """
            mutation EditKnowledgeNote($input: EditKnowledgeNoteInput!) {
              editKnowledgeNote(input: $input) {
                note { \(Self.knowledgeNoteFields) }
              }
            }
            """
        let reply: DataReply = try await graphql(
            query,
            variables: ["input": ["base": base, "id": id, "title": title, "body": body, "tags": tags]]
        )
        return reply.editKnowledgeNote.note
    }

    func removeKnowledgeNote(base: String, id: String) async throws {
        let query = """
            mutation RemoveKnowledgeNote($base: String!, $id: String!) {
              removeKnowledgeNote(base: $base, id: $id) { base }
            }
            """
        let _: Ignored = try await graphql(query, variables: ["base": base, "id": id])
    }
}

struct KnowledgeStateDTO: Decodable, Sendable {
    let bases: [KnowledgeBaseDTO]
    let model: String?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        bases = c.value(.bases, or: [])
        model = c.optional(.model)
    }

    enum CodingKeys: String, CodingKey { case bases, model }
}

struct KnowledgeBaseDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let level: String
    let owner: String?
    let name: String
    let provider: String
    let description: String?
    let memory: Bool
    let notes: Int
    let embedded: Int
    let stale: Int
    let error: String?
    let createdAt: UInt64
    let updatedAt: UInt64

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        level = c.value(.level, or: "global")
        owner = c.optional(.owner)
        name = c.value(.name, or: id)
        provider = c.value(.provider, or: "sqlite")
        description = c.optional(.description)
        memory = c.value(.memory, or: false)
        notes = c.value(.notes, or: 0)
        embedded = c.value(.embedded, or: 0)
        stale = c.value(.stale, or: 0)
        error = c.optional(.error)
        createdAt = c.value(.createdAt, or: 0)
        updatedAt = c.value(.updatedAt, or: 0)
    }

    enum CodingKeys: String, CodingKey {
        case id, level, owner, name, provider, description, memory,
             notes, embedded, stale, error, createdAt, updatedAt
    }
}

private struct KnowledgeNotesReply: Decodable {
    let notes: [KnowledgeNoteDTO]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        notes = c.value(.notes, or: [])
    }

    enum CodingKeys: String, CodingKey { case notes }
}

private struct KnowledgeSavedReply: Decodable {
    let note: KnowledgeNoteDTO
}

struct KnowledgeNoteDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let base: String
    let title: String
    let body: String
    let tags: [String]
    let source: String?
    let embedded: Bool
    let chunks: Int
    let createdAt: UInt64
    let updatedAt: UInt64

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        base = c.value(.base, or: "")
        title = c.value(.title, or: "")
        body = c.value(.body, or: "")
        tags = c.value(.tags, or: [])
        source = c.optional(.source)
        embedded = c.value(.embedded, or: false)
        chunks = c.value(.chunks, or: 0)
        createdAt = c.value(.createdAt, or: 0)
        updatedAt = c.value(.updatedAt, or: 0)
    }

    enum CodingKeys: String, CodingKey {
        case id, base, title, body, tags, source, embedded, chunks, createdAt, updatedAt
    }
}

struct KnowledgeHitDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let base: String
    let title: String
    let body: String
    let tags: [String]
    let source: String?
    let score: Double
    let chunk: Int
    let updatedAt: UInt64

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        base = c.value(.base, or: "")
        title = c.value(.title, or: "")
        body = c.value(.body, or: "")
        tags = c.value(.tags, or: [])
        source = c.optional(.source)
        score = c.value(.score, or: 0)
        chunk = c.value(.chunk, or: 0)
        updatedAt = c.value(.updatedAt, or: 0)
    }

    enum CodingKeys: String, CodingKey {
        case id, base, title, body, tags, source, score, chunk, updatedAt
    }
}

struct KnowledgeSearchDTO: Decodable, Sendable {
    let query: String
    let semantic: Bool
    let hits: [KnowledgeHitDTO]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        query = c.value(.query, or: "")
        semantic = c.value(.semantic, or: false)
        hits = c.value(.hits, or: [])
    }

    enum CodingKeys: String, CodingKey { case query, semantic, hits }
}

// MARK: - Store Files & Directories API

extension NodeAPI {
    func listDirectory(path: String = "") async throws -> FsListingDTO {
        try await post("/api/fs/list", ["path": path])
    }

    func readFile(path: String) async throws -> FsContentDTO {
        try await post("/api/fs/read", ["path": path])
    }
}

struct FileEntryDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let name: String
    let isDir: Bool
    let isSymlink: Bool
    let size: UInt64
    let modified: UInt64?

    var id: String { name }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = c.value(.name, or: "")
        isDir = c.value(.is_dir, or: false)
        isSymlink = c.value(.is_symlink, or: false)
        size = c.value(.size, or: 0)
        modified = c.optional(.modified)
    }

    enum CodingKeys: String, CodingKey { case name, is_dir, is_symlink, size, modified }
}

struct FsListingDTO: Decodable, Equatable, Sendable {
    let path: String
    let parent: String?
    let entries: [FileEntryDTO]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = c.value(.path, or: "")
        parent = c.optional(.parent)
        entries = c.value(.entries, or: [])
    }

    enum CodingKeys: String, CodingKey { case path, parent, entries }
}

struct FsContentDTO: Decodable, Equatable, Sendable {
    let path: String
    let content: String
    let size: UInt64
    let modified: UInt64?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = c.value(.path, or: "")
        content = c.value(.content, or: "")
        size = c.value(.size, or: 0)
        modified = c.optional(.modified)
    }

    enum CodingKeys: String, CodingKey { case path, content, size, modified }
}

// MARK: - Notifications API

extension NodeAPI {
    func notifications() async throws -> NotificationsStateDTO {
        try await get("/api/notifications")
    }

    func ackNotification(
        action: String,
        id: String? = nil,
        ids: [String] = [],
        snoozeMs: UInt64? = nil,
        threadKey: String? = nil
    ) async throws -> NotificationsStateDTO {
        var body: [String: Any] = ["action": action]
        if let id, !id.isEmpty { body["id"] = id }
        if !ids.isEmpty { body["ids"] = ids }
        if let snoozeMs { body["snooze_ms"] = snoozeMs }
        if let threadKey, !threadKey.isEmpty { body["thread_key"] = threadKey }
        return try await post("/api/notifications/ack", body)
    }

    func markAllNotificationsRead() async throws -> NotificationsStateDTO {
        try await post("/api/notifications/read-all", [:])
    }

    func saveNotificationSettings(_ settings: NotificationSettingsDTO) async throws -> NotificationsStateDTO {
        let data = try JSONEncoder().encode(settings)
        let dict = (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        return try await post("/api/notifications/settings", dict)
    }
}

struct NotificationRuleDTO: Codable, Equatable, Hashable, Sendable {
    var enabled: Bool
    var desktop: Bool
    var sound: Bool

    init(enabled: Bool = true, desktop: Bool = true, sound: Bool = true) {
        self.enabled = enabled
        self.desktop = desktop
        self.sound = sound
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = c.value(.enabled, or: true)
        desktop = c.value(.desktop, or: true)
        sound = c.value(.sound, or: true)
    }

    enum CodingKeys: String, CodingKey { case enabled, desktop, sound }
}

struct TaggedInChatsSettingsDTO: Codable, Equatable, Hashable, Sendable {
    var enabled: Bool
    var direct_mention: NotificationRuleDTO
    var everyone_mention: NotificationRuleDTO
    var direct_message: NotificationRuleDTO

    init(
        enabled: Bool = true,
        direct_mention: NotificationRuleDTO = NotificationRuleDTO(),
        everyone_mention: NotificationRuleDTO = NotificationRuleDTO(enabled: true, desktop: true, sound: false),
        direct_message: NotificationRuleDTO = NotificationRuleDTO()
    ) {
        self.enabled = enabled
        self.direct_mention = direct_mention
        self.everyone_mention = everyone_mention
        self.direct_message = direct_message
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = c.value(.enabled, or: true)
        direct_mention = c.value(.direct_mention, or: NotificationRuleDTO())
        everyone_mention = c.value(
            .everyone_mention, or: NotificationRuleDTO(enabled: true, desktop: true, sound: false))
        direct_message = c.value(.direct_message, or: NotificationRuleDTO())
    }

    enum CodingKeys: String, CodingKey {
        case enabled, direct_mention, everyone_mention, direct_message
    }
}

struct StartedByMeSettingsDTO: Codable, Equatable, Hashable, Sendable {
    var enabled: Bool
    var need_answer: NotificationRuleDTO
    var finished: NotificationRuleDTO
    var failed: NotificationRuleDTO
    var waiting_on_unlock: NotificationRuleDTO
    var goal_closed: NotificationRuleDTO
    var reported: NotificationRuleDTO

    init(
        enabled: Bool = true,
        need_answer: NotificationRuleDTO = NotificationRuleDTO(),
        finished: NotificationRuleDTO = NotificationRuleDTO(),
        failed: NotificationRuleDTO = NotificationRuleDTO(),
        waiting_on_unlock: NotificationRuleDTO = NotificationRuleDTO(),
        goal_closed: NotificationRuleDTO = NotificationRuleDTO(enabled: true, desktop: false, sound: false),
        reported: NotificationRuleDTO = NotificationRuleDTO(enabled: true, desktop: false, sound: false)
    ) {
        self.enabled = enabled
        self.need_answer = need_answer
        self.finished = finished
        self.failed = failed
        self.waiting_on_unlock = waiting_on_unlock
        self.goal_closed = goal_closed
        self.reported = reported
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = c.value(.enabled, or: true)
        need_answer = c.value(.need_answer, or: NotificationRuleDTO())
        finished = c.value(.finished, or: NotificationRuleDTO())
        failed = c.value(.failed, or: NotificationRuleDTO())
        waiting_on_unlock = c.value(.waiting_on_unlock, or: NotificationRuleDTO())
        goal_closed = c.value(.goal_closed, or: NotificationRuleDTO(enabled: true, desktop: false, sound: false))
        reported = c.value(.reported, or: NotificationRuleDTO(enabled: true, desktop: false, sound: false))
    }

    enum CodingKeys: String, CodingKey {
        case enabled, need_answer, finished, failed, waiting_on_unlock, goal_closed, reported
    }
}

struct NotificationSettingsDTO: Codable, Equatable, Hashable, Sendable {
    var desktop_enabled: Bool
    var sound_enabled: Bool
    var suppress_active_thread: Bool
    var muted_until: UInt64?
    var tagged_in_chats: TaggedInChatsSettingsDTO
    var started_by_me: StartedByMeSettingsDTO

    init(
        desktop_enabled: Bool = true,
        sound_enabled: Bool = true,
        suppress_active_thread: Bool = true,
        muted_until: UInt64? = nil,
        tagged_in_chats: TaggedInChatsSettingsDTO = TaggedInChatsSettingsDTO(),
        started_by_me: StartedByMeSettingsDTO = StartedByMeSettingsDTO()
    ) {
        self.desktop_enabled = desktop_enabled
        self.sound_enabled = sound_enabled
        self.suppress_active_thread = suppress_active_thread
        self.muted_until = muted_until
        self.tagged_in_chats = tagged_in_chats
        self.started_by_me = started_by_me
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        desktop_enabled = c.value(.desktop_enabled, or: true)
        sound_enabled = c.value(.sound_enabled, or: true)
        suppress_active_thread = c.value(.suppress_active_thread, or: true)
        muted_until = c.optional(.muted_until)
        tagged_in_chats = c.value(.tagged_in_chats, or: TaggedInChatsSettingsDTO())
        started_by_me = c.value(.started_by_me, or: StartedByMeSettingsDTO())
    }

    enum CodingKeys: String, CodingKey {
        case desktop_enabled, sound_enabled, suppress_active_thread, muted_until,
             tagged_in_chats, started_by_me
    }
}

struct NotificationItemDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    /// `"tagged_in_chats"` or `"started_by_me"`.
    let category: String
    /// `"direct_mention"`, `"everyone_mention"`, `"direct_message"`, `"need_answer"`,
    /// `"finished"`, `"failed"`, `"waiting_on_unlock"`, `"goal_closed"`, or `"reported"`.
    let kind: String
    /// `"blocking"`, `"error"`, or `"outcome"`.
    let tier: String
    let title: String
    let body: String
    let href: String
    let agent: String?
    let runID: String?
    let roomID: String?
    let roomTitle: String?
    let senderLabel: String?
    let conversationTitle: String?
    /// Unix milliseconds.
    let createdAt: UInt64
    let read: Bool
    let resolved: Bool
    /// Unix milliseconds until snoozed, if any.
    let snoozedUntil: UInt64?
    let desktop: Bool
    let sound: Bool
    let ask: Ask?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        category = c.value(.category, or: "started_by_me")
        kind = c.value(.kind, or: "finished")
        tier = c.value(.tier, or: "outcome")
        title = c.value(.title, or: "")
        body = c.value(.body, or: "")
        href = c.value(.href, or: "/chats")
        agent = c.optional(.agent)
        runID = c.optional(.run_id)
        roomID = c.optional(.room_id)
        roomTitle = c.optional(.room_title)
        senderLabel = c.optional(.sender_label)
        conversationTitle = c.optional(.conversation_title)
        createdAt = c.value(.created_at, or: 0)
        read = c.value(.read, or: false)
        resolved = c.value(.resolved, or: false)
        snoozedUntil = c.optional(.snoozed_until)
        desktop = c.value(.desktop, or: false)
        sound = c.value(.sound, or: false)
        ask = c.optional(.ask)
    }

    enum CodingKeys: String, CodingKey {
        case id, category, kind, tier, title, body, href, agent, run_id, room_id, room_title,
             sender_label, conversation_title, created_at, read, resolved, snoozed_until,
             desktop, sound, ask
    }
}

struct NotificationsStateDTO: Decodable, Equatable, Sendable {
    let items: [NotificationItemDTO]
    let unreadCount: Int
    let attentionCount: Int
    let settings: NotificationSettingsDTO
    let watchedThreads: [String]
    let mutedThreads: [String]
    let serverNow: UInt64

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = c.value(.items, or: [])
        unreadCount = c.value(.unread_count, or: 0)
        attentionCount = c.value(.attention_count, or: 0)
        settings = c.value(.settings, or: NotificationSettingsDTO())
        watchedThreads = c.value(.watched_threads, or: [])
        mutedThreads = c.value(.muted_threads, or: [])
        serverNow = c.value(.server_now, or: 0)
    }

    enum CodingKeys: String, CodingKey {
        case items, unread_count, attention_count, settings, watched_threads, muted_threads, server_now
    }
}
