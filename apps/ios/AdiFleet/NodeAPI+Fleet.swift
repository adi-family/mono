import Foundation

// MARK: - Fleet, Mesh & System Control Panel API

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

    func stopMesh() async throws {
        let _: Ignored = try await post("/api/mesh/stop", [:])
    }

    func fleetPeers() async throws -> [FleetPeerDTO] {
        let reply: FleetPeersReply = try await get("/api/fleet")
        return reply.nodes
    }

    func fleetInvites() async throws -> [FleetPendingInviteDTO] {
        let reply: FleetInvitesReply = try await get("/api/fleet/invites")
        return reply.invites
    }

    func mintFleetInvite(petname: String? = nil, role: String? = nil) async throws -> FleetInviteDTO {
        var body: [String: Any] = [:]
        if let petname, !petname.isEmpty { body["petname"] = petname }
        if let role, !role.isEmpty { body["role"] = role }
        return try await post("/api/fleet/invite", body)
    }

    func cancelFleetInvite(nonce: String) async throws {
        let _: Ignored = try await post("/api/fleet/invites/cancel", ["nonce": nonce])
    }

    func addFleetGrant(petname: String, grant: String) async throws {
        let _: Ignored = try await post("/api/fleet/grants/add", ["petname": petname, "grant": grant])
    }

    func removeFleetGrant(petname: String, grant: String) async throws {
        let _: Ignored = try await post("/api/fleet/grants/remove", ["petname": petname, "grant": grant])
    }

    func renameFleetPeer(petname: String, to newName: String) async throws {
        let _: Ignored = try await post("/api/fleet/rename", ["petname": petname, "to": newName])
    }

    func unpairFleetPeer(petname: String) async throws {
        let _: Ignored = try await post("/api/fleet/unpair", ["petname": petname])
    }

    func checkUpdates() async throws {
        let _: Ignored = try await post("/api/update/check", [:])
    }
}

// MARK: - DTOs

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
    let key: String
    let nickname: String
    let pairedAt: UInt64
    let grants: [String]
    let active: Bool
    let lastReached: UInt64?
    let role: String

    var id: String { petname }

    var shortKey: String {
        key.count > 16 ? "\(key.prefix(8))…\(key.suffix(6))" : key
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        petname = c.value(.petname, or: "")
        key = c.value(.key, or: "")
        nickname = c.value(.nickname, or: petname)
        pairedAt = c.value(.paired_at, or: 0)
        grants = c.value(.grants, or: [])
        active = c.value(.active, or: false)
        lastReached = c.optional(.last_reached)
        role = c.value(.role, or: "admin")
    }

    enum CodingKeys: String, CodingKey {
        case petname, key, nickname, paired_at, grants, active, last_reached, role
    }
}

private struct FleetInvitesReply: Decodable {
    let invites: [FleetPendingInviteDTO]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        invites = c.value(.invites, or: [])
    }

    enum CodingKeys: String, CodingKey { case invites }
}

struct FleetPendingInviteDTO: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let nonce: String
    let expires: UInt64
    let petname: String?
    let role: String?

    var id: String { nonce }

    var shortNonce: String {
        nonce.count > 12 ? String(nonce.prefix(12)) + "…" : nonce
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nonce = c.value(.nonce, or: "")
        expires = c.value(.expires, or: 0)
        petname = c.optional(.petname)
        role = c.optional(.role)
    }

    enum CodingKeys: String, CodingKey { case nonce, expires, petname, role }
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
    let peers: [FleetPeerDTO]
    let invites: [FleetPendingInviteDTO]
    let failure: String?

    var online: Bool { system != nil || mesh != nil }
    var runningServices: Int { system?.services.filter(\.running).count ?? 0 }
    var totalServices: Int { system?.services.count ?? 0 }
    var healthy: Bool { online && totalServices > 0 && runningServices == totalServices }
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
            async let peersReq = try? api.fleetPeers()
            async let invitesReq = try? api.fleetInvites()
            let (sys, mesh, peers, invites) = try await (sysReq, meshReq, peersReq, invitesReq)
            byNode[node] = NodeTelemetry(
                system: sys,
                mesh: mesh,
                peers: peers ?? [],
                invites: invites ?? [],
                failure: nil
            )
            EventLog.shared.succeeded(node, "Fleet")
        } catch {
            let existing = byNode[node]
            byNode[node] = NodeTelemetry(
                system: nil,
                mesh: existing?.mesh,
                peers: existing?.peers ?? [],
                invites: existing?.invites ?? [],
                failure: error.localizedDescription
            )
            EventLog.shared.failed(node, "Fleet", error.localizedDescription)
        }
    }
}
