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
