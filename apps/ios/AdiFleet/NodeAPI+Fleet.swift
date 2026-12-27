import Foundation

// MARK: - Fleet, Mesh, ACL & System Control Panel API

extension NodeAPI {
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

    func fleetPeers() async throws -> [FleetPeerDTO] {
        let reply: FleetPeersReply = try await get("/api/fleet")
        return reply.nodes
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

struct AclMeDTO: Decodable, Equatable, Sendable {
    let local: Bool
    let role: String
    let isFullAdmin: Bool
    let permissions: [String: Bool]

    var canGenerateCode: Bool {
        isFullAdmin || permissions["fleet:manage"] == true
    }

    var canManageMesh: Bool {
        isFullAdmin || permissions["mesh:manage"] == true
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        local = c.value(.local, or: false)
        role = c.value(.role, or: "member")
        isFullAdmin = c.value(.is_full_admin, or: false)
        permissions = c.value(.permissions, or: [:])
    }

    enum CodingKeys: String, CodingKey { case local, role, is_full_admin, permissions }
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

private struct FleetPeersReply: Decodable {
    let nodes: [FleetPeerDTO]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nodes = c.value(.nodes, or: [])
    }

    enum CodingKeys: String, CodingKey { case nodes }
}

struct FleetPeerDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let petname: String
    let active: Bool

    var id: String { petname }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        petname = c.value(.petname, or: "")
        active = c.value(.active, or: false)
    }

    enum CodingKeys: String, CodingKey { case petname, active }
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
    let system: SystemStatusDTO?
    let mesh: MeshStateDTO?
    let acl: AclMeDTO?
    let peerCount: Int
    let failure: String?

    var online: Bool { system != nil || mesh != nil }
    var runningServices: Int { system?.services.filter(\.running).count ?? 0 }
    var totalServices: Int { system?.services.count ?? 0 }
    var healthy: Bool { online && totalServices > 0 && runningServices == totalServices }
    var canGenerateCode: Bool { acl?.canGenerateCode == true }
    var canManageMesh: Bool { acl?.canManageMesh == true }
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

    func refresh(_ node: String) async {
        loading.insert(node)
        defer { loading.remove(node) }
        let api = NodeAPI(node: node)
        do {
            async let sysReq = api.systemStatus()
            async let meshReq = try? api.meshState()
            async let aclReq = try? api.aclMe()
            async let peersReq = try? api.fleetPeers()
            let (sys, mesh, acl, peers) = try await (sysReq, meshReq, aclReq, peersReq)
            byNode[node] = NodeTelemetry(
                system: sys,
                mesh: mesh,
                acl: acl,
                peerCount: peers?.count ?? 0,
                failure: nil
            )
            EventLog.shared.succeeded(node, "Fleet")
        } catch {
            let existing = byNode[node]
            byNode[node] = NodeTelemetry(
                system: nil,
                mesh: existing?.mesh,
                acl: existing?.acl,
                peerCount: existing?.peerCount ?? 0,
                failure: error.localizedDescription
            )
            EventLog.shared.failed(node, "Fleet", error.localizedDescription)
        }
    }
}
