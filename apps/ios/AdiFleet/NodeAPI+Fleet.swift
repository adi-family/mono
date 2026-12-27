import Foundation

// MARK: - Fleet, Health, Mesh, ACL & System Control Panel API

extension NodeAPI {
    func health() async throws -> NodeHealthDTO {
        struct DataReply: Decodable { let health: NodeHealthDTO }
        let query = """
            query Health {
              health { ok service version uptimeSecs }
            }
            """
        let reply: DataReply = try await graphql(query)
        return reply.health
    }

    func systemStatus() async throws -> SystemStatusDTO {
        try await get("/api/system")
    }

    func meshState() async throws -> MeshStateDTO {
        try await get("/api/mesh")
    }

    func startMesh() async throws {
        let _: Ignored = try await post("/api/mesh/start", [:])
    }

    func aclMe() async throws -> AclMeDTO {
        try await get("/api/acl/me")
    }

    func siblingsMe() async throws -> SiblingsMeDTO {
        try await get("/api/siblings")
    }

    func requestSibling(target: String) async throws -> SiblingsMeDTO {
        try await post("/api/siblings/request", ["target": target])
    }

    func confirmSibling(from: String) async throws -> SiblingsMeDTO {
        try await post("/api/siblings/confirm", ["from": from])
    }

    func cancelSibling(other: String) async throws -> SiblingsMeDTO {
        try await post("/api/siblings/cancel", ["other": other])
    }

    func unlinkSibling(member: String? = nil) async throws -> SiblingsMeDTO {
        var body: [String: Any] = [:]
        if let member, !member.isEmpty { body["member"] = member }
        return try await post("/api/siblings/unlink", body)
    }

    func generatePairingCode(petname: String? = nil, role: String? = nil) async throws -> FleetInviteDTO {
        var body: [String: Any] = [:]
        if let petname, !petname.isEmpty { body["petname"] = petname }
        if let role, !role.isEmpty { body["role"] = role }
        return try await post("/api/fleet/invite", body)
    }

    func checkUpdates() async throws {
        let _: Ignored = try await post("/api/update/check", [:])
    }
}

// MARK: - DTOs

struct NodeHealthDTO: Decodable, Equatable, Sendable {
    let ok: Bool
    let service: String
    let version: String
    let uptimeSecs: UInt64

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = c.value(.ok, or: true)
        service = c.value(.service, or: "adi-app")
        version = c.value(.version, or: "")
        uptimeSecs = c.value(.uptimeSecs, or: 0)
    }

    var uptimeText: String? {
        guard uptimeSecs > 0 else { return nil }
        if uptimeSecs < 60 { return "up \(uptimeSecs)s" }
        if uptimeSecs < 3600 { return "up \(uptimeSecs / 60)m" }
        let hours = uptimeSecs / 3600
        let mins = (uptimeSecs % 3600) / 60
        if hours < 24 { return mins > 0 ? "up \(hours)h \(mins)m" : "up \(hours)h" }
        let days = hours / 24
        let remHours = hours % 24
        return remHours > 0 ? "up \(days)d \(remHours)h" : "up \(days)d"
    }

    enum CodingKeys: String, CodingKey { case ok, service, version, uptimeSecs }
}

struct AclMeDTO: Decodable, Equatable, Sendable {
    let local: Bool
    let role: String
    let isFullAdmin: Bool
    let permissions: [String: Bool]
    let selfId: String
    let siblings: [String]
    let pendingSiblingRequests: Int

    func can(_ perm: String) -> Bool {
        isFullAdmin || permissions[perm] == true
    }

    var canGenerateCode: Bool { can("fleet:manage") }
    var canReadSystem: Bool { can("system:read") }
    var canReadMesh: Bool { can("mesh:read") }
    var canManageMesh: Bool { can("mesh:manage") }
    var canReadFiles: Bool { can("fs:read") }
    var canCheckUpdates: Bool { can("update:check") }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        local = c.value(.local, or: false)
        role = c.value(.role, or: "member")
        isFullAdmin = c.value(.is_full_admin, or: false)
        permissions = c.value(.permissions, or: [:])
        selfId = c.value(.self_id, or: "")
        siblings = c.value(.siblings, or: [])
        pendingSiblingRequests = c.value(.pending_sibling_requests, or: 0)
    }

    enum CodingKeys: String, CodingKey {
        case local, role, is_full_admin, permissions, self_id, siblings, pending_sibling_requests
    }
}

struct SiblingRequestDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let from: String
    let to: String
    let createdAt: UInt64

    var id: String { "\(from)->\(to)" }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        from = c.value(.from, or: "")
        to = c.value(.to, or: "")
        createdAt = c.value(.created_at, or: 0)
    }

    enum CodingKeys: String, CodingKey { case from, to, created_at }
}

struct SiblingCandidateDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let label: String
    let isLocal: Bool
    let active: Bool

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        label = c.value(.label, or: id)
        isLocal = c.value(.is_local, or: false)
        active = c.value(.active, or: false)
    }

    enum CodingKeys: String, CodingKey { case id, label, is_local, active }
}

struct SiblingsMeDTO: Decodable, Equatable, Sendable {
    let selfId: String
    let localNickname: String
    let siblings: [String]
    let outgoing: [SiblingRequestDTO]
    let incoming: [SiblingRequestDTO]
    let candidates: [SiblingCandidateDTO]
    let groups: [[String]]

    var isGrouped: Bool { siblings.count >= 2 }

    func displayName(for memberId: String) -> String {
        if memberId == "local" {
            let trimmed = localNickname.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "This machine (local)" : "This machine (\(trimmed))"
        }
        return memberId
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        selfId = c.value(.self_id, or: "")
        localNickname = c.value(.local_nickname, or: "")
        siblings = c.value(.siblings, or: [])
        outgoing = c.value(.outgoing, or: [])
        incoming = c.value(.incoming, or: [])
        candidates = c.value(.candidates, or: [])
        groups = c.value(.groups, or: [])
    }

    enum CodingKeys: String, CodingKey {
        case self_id, local_nickname, siblings, outgoing, incoming, candidates, groups
    }
}

struct SystemStatusDTO: Decodable, Equatable, Sendable {
    let anyRunning: Bool
    let services: [SystemServiceDTO]
    let liveRuns: Int
    let setupReady: Bool

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        anyRunning = c.value(.any_running, or: false)
        services = c.value(.services, or: [])
        liveRuns = c.value(.live_runs, or: 0)
        setupReady = (c.optional(.setup) as Setup?)?.ready ?? false
    }

    /// Extract the ADI version string from the Updates service detail (e.g. `"1.73.0 · up to date"`).
    var version: String? {
        guard let detail = services.first(where: { $0.id == "update" })?.detail else { return nil }
        let first = detail.split(separator: "·").first?.trimmingCharacters(in: .whitespaces) ?? ""
        return first.isEmpty ? nil : first
    }

    private struct Setup: Decodable { let ready: Bool? }

    enum CodingKeys: String, CodingKey { case any_running, services, live_runs, setup }
}

struct SystemServiceDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let name: String
    let enabled: Bool
    let running: Bool
    let detail: String

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        name = c.value(.name, or: id)
        enabled = c.value(.enabled, or: false)
        running = c.value(.running, or: false)
        detail = c.value(.detail, or: "")
    }

    enum CodingKeys: String, CodingKey { case id, name, enabled, running, detail }
}

struct MeshStateDTO: Decodable, Equatable, Sendable {
    let id: String
    let running: Bool
    let enabled: Bool

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.value(.id, or: "")
        running = c.value(.running, or: false)
        enabled = c.value(.enabled, or: false)
    }

    enum CodingKeys: String, CodingKey { case id, running, enabled }
}

struct FleetInviteDTO: Decodable, Equatable, Identifiable, Sendable {
    let token: String
    let expires: UInt64
    let ttlSecs: Int

    var id: String { token }

    var joinCommand: String { "adi-mono mesh join \(token)" }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        token = c.value(.token, or: "")
        expires = c.value(.expires, or: 0)
        ttlSecs = c.value(.ttl_secs, or: 600)
    }

    enum CodingKeys: String, CodingKey { case token, expires, ttl_secs }
}

// MARK: - Fleet Control Panel Telemetry Store

/// Live operational snapshot for one paired machine in the Fleet control panel.
struct NodeTelemetry: Equatable, Sendable {
    let health: NodeHealthDTO?
    let system: SystemStatusDTO?
    let mesh: MeshStateDTO?
    let acl: AclMeDTO?
    let siblings: SiblingsMeDTO?
    let failure: String?

    var online: Bool { health?.ok == true || system != nil || mesh != nil }
    var runningServices: Int { system?.services.filter(\.running).count ?? 0 }
    var totalServices: Int { system?.services.count ?? 0 }
    var healthy: Bool {
        guard online else { return false }
        if totalServices > 0 { return runningServices == totalServices }
        return true
    }
    var canGenerateCode: Bool { acl?.canGenerateCode == true }
    var canManageMesh: Bool { acl?.canManageMesh == true }
    var canReadFiles: Bool { acl?.canReadFiles ?? false }
    var canCheckUpdates: Bool { acl?.canCheckUpdates == true }
    var pendingSiblingRequests: Int {
        siblings?.incoming.count ?? acl?.pendingSiblingRequests ?? 0
    }
}

@MainActor
@Observable
final class FleetTelemetryStore {
    private(set) var byNode: [String: NodeTelemetry] = [:]
    private(set) var loading: Set<String> = []

    func refresh(_ nodes: [Node]) async {
        let known = Set(nodes.map(\.petname))
        byNode = byNode.filter { known.contains($0.key) }
        await withTaskGroup(of: Void.self) { group in
            for node in nodes {
                group.addTask { @MainActor in await self.refresh(node.petname) }
            }
        }
    }

    /// Probes `/api/health`, `/api/acl/me`, and `/api/siblings` (all open to every authenticated
    /// peer), then fetches `/api/system` and `/api/mesh` only when the peer's ACL grants
    /// `system:read` / `mesh:read`.
    func refresh(_ node: String) async {
        loading.insert(node)
        defer { loading.remove(node) }
        let api = NodeAPI(node: node)
        do {
            async let healthReq = api.health()
            async let aclReq = try? api.aclMe()
            async let siblingsReq = try? api.siblingsMe()
            let (health, acl, siblings) = try await (healthReq, aclReq, siblingsReq)

            let sys: SystemStatusDTO? = (acl?.canReadSystem ?? false)
                ? (try? await api.systemStatus())
                : nil
            let mesh: MeshStateDTO? = (acl?.canReadMesh ?? false)
                ? (try? await api.meshState())
                : nil

            byNode[node] = NodeTelemetry(
                health: health,
                system: sys,
                mesh: mesh,
                acl: acl,
                siblings: siblings,
                failure: nil
            )
            EventLog.shared.succeeded(node, "Fleet")
        } catch {
            let existing = byNode[node]
            byNode[node] = NodeTelemetry(
                health: nil,
                system: nil,
                mesh: existing?.mesh,
                acl: existing?.acl,
                siblings: existing?.siblings,
                failure: error.localizedDescription
            )
            EventLog.shared.failed(node, "Fleet", error.localizedDescription)
        }
    }

    func setSiblings(_ siblings: SiblingsMeDTO, for node: String) {
        if let existing = byNode[node] {
            byNode[node] = NodeTelemetry(
                health: existing.health,
                system: existing.system,
                mesh: existing.mesh,
                acl: existing.acl,
                siblings: siblings,
                failure: existing.failure
            )
        }
    }
}
