import SwiftUI

/// The Fleet Control Panel: live health, services, mesh state, paired peers, grants, and invites
/// across every machine this device is paired with — without duplicating the Apps grid.
struct ContentView: View {
    let model: FleetModel
    let chats: ChatStore
    let tasks: TaskStore
    let knowledge: KnowledgeStore
    /// A Home Screen shortcut or `adi://` deep link waiting for the fleet to load.
    @Binding var pending: PendingLink?

    @Environment(\.scenePhase) private var scenePhase
    @State private var telemetry = FleetTelemetryStore()
    @State private var pairing = false
    @State private var path = NavigationPath()
    @State private var showingLog = false
    @State private var pickingNodeFor: PendingLink?
    @State private var mintedInvite: MintedInviteSheetData?
    @State private var actionFailure: String?
    @State private var reconnecting = false

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.nodes.isEmpty {
                    empty
                } else {
                    panel
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(ADI.bg)
            .navigationTitle("Fleet")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .adiLeading) {
                    Button {
                        showingLog = true
                    } label: {
                        HStack(spacing: 5) {
                            LucideIcon(icon: .circleAlert, label: "Event log")
                                .foregroundStyle(EventLog.shared.open > 0 ? ADI.err : ADI.ink2)
                            if EventLog.shared.open > 0 {
                                Text("\(EventLog.shared.open)")
                                    .font(ADI.TextStyle.label.monospacedDigit())
                                    .foregroundStyle(ADI.err)
                            }
                        }
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        pairing = true
                    } label: {
                        Label {
                            Text("Pair a node")
                        } icon: {
                            LucideIcon(icon: .plus)
                        }
                    }
                    .disabled(!model.ready)
                }
            }
            .navigationDestination(for: FleetRoute.self) { route in
                switch route {
                case let .node(node):
                    NodeControlView(
                        node: node,
                        model: model,
                        telemetry: telemetry,
                        onOpenService: { service, subPath in
                            path.append(FleetRoute.service(
                                node: node,
                                service: service,
                                share: !model.granted(service, on: node),
                                path: subPath
                            ))
                        },
                        onOpenOtherService: {
                            path.append(FleetRoute.anyService(node: node))
                        },
                        onBrowseFiles: {
                            path.append(AdiDestination.file(
                                FileRoute(node: node.petname, path: "", isDirectory: true)))
                        },
                        onUnpaired: {
                            if !path.isEmpty { path.removeLast() }
                        }
                    )
                case let .service(node, service, share, targetPath):
                    ServiceView(
                        node: node,
                        service: service,
                        share: share,
                        path: targetPath,
                        model: model
                    )
                case let .anyService(node):
                    AnyServiceView(node: node, model: model)
                }
            }
            .adiDestinations(model: model, chats: chats, tasks: tasks, knowledge: knowledge) {
                path.append($0)
            }
            .sheet(isPresented: $pairing) { PairView(model: model) }
            .sheet(isPresented: $showingLog) {
                EventLogView()
                    #if os(macOS)
                    .frame(minWidth: 480, minHeight: 380)
                    #endif
            }
            .sheet(item: $mintedInvite) { item in
                MintedInviteSheet(nodeName: item.node, invite: item.invite)
            }
            .confirmationDialog(
                "Choose a machine",
                isPresented: .init(
                    get: { pickingNodeFor != nil },
                    set: { if !$0 { pickingNodeFor = nil } }
                ),
                titleVisibility: .visible
            ) {
                if let target = pickingNodeFor {
                    ForEach(model.nodes) { node in
                        Button(node.petname) {
                            pickingNodeFor = nil
                            pushService(node: node, service: target.service, path: target.path)
                        }
                    }
                }
                Button("Cancel", role: .cancel) { pickingNodeFor = nil }
            } message: {
                Text("Select which paired machine should open this ADI link.")
            }
            .alert(
                "Something went wrong",
                isPresented: .init(
                    get: { (actionFailure ?? model.failure) != nil },
                    set: { if !$0 { actionFailure = nil; model.failure = nil } }
                )
            ) {
                Button("OK", role: .cancel) {
                    actionFailure = nil
                    model.failure = nil
                }
            } message: {
                Text(actionFailure ?? model.failure ?? "")
            }
        }
        .task(id: WatchKey(nodes: model.nodes.map(\.petname), active: scenePhase == .active)) {
            guard scenePhase == .active, !model.nodes.isEmpty else { return }
            while !Task.isCancelled {
                await telemetry.refresh(model.nodes)
                try? await Task.sleep(for: .seconds(10))
            }
        }
        .onAppear { if let link = pending { open(link) } }
        .onChange(of: pending) { _, link in
            if let link { open(link) }
        }
        .onChange(of: model.nodes) { _, _ in
            if let link = pending { open(link) }
        }
    }

    private struct WatchKey: Equatable {
        let nodes: [String]
        let active: Bool
    }

    // MARK: - Deep links

    private func open(_ link: PendingLink) {
        if let petname = link.node {
            guard let node = model.nodes.first(where: { $0.petname == petname }) else { return }
            pending = nil
            pushService(node: node, service: link.service, path: link.path)
            return
        }
        guard !model.nodes.isEmpty else { return }
        pending = nil
        if model.nodes.count == 1, let only = model.nodes.first {
            pushService(node: only, service: link.service, path: link.path)
        } else {
            pickingNodeFor = link
        }
    }

    private func pushService(node: Node, service: String, path targetPath: String) {
        path = NavigationPath([FleetRoute.service(
            node: node,
            service: service,
            share: !model.granted(service, on: node),
            path: targetPath
        )])
    }

    // MARK: - Summary & Control List

    private var onlineCount: Int {
        model.nodes.filter { telemetry.byNode[$0.petname]?.online == true }.count
    }

    private var liveRunsCount: Int {
        model.nodes.reduce(0) { $0 + (telemetry.byNode[$1.petname]?.system?.liveRuns ?? 0) }
    }

    private var totalPeersCount: Int {
        model.nodes.reduce(0) { $0 + (telemetry.byNode[$1.petname]?.peers.count ?? 0) }
    }

    private var shortOwnKey: String {
        let k = model.key
        return k.count > 16 ? "\(k.prefix(8))…\(k.suffix(6))" : (k.isEmpty ? "—" : k)
    }

    private var panel: some View {
        VStack(spacing: 0) {
            fleetSummaryHeader
            Hairline()
            List {
                Section {
                    ForEach(model.nodes) { node in
                        nodeControlRow(node)
                            .adiRow()
                            .swipeActions {
                                Button("Unpair", role: .destructive) {
                                    Task { await model.forget(node) }
                                }
                            }
                            .contextMenu {
                                Button("Manage machine") {
                                    path.append(FleetRoute.node(node))
                                }
                                Button("Open control panel") {
                                    pushService(node: node, service: "app", path: "/")
                                }
                                Button("Mint invite…") {
                                    mintInvite(on: node)
                                }
                                Button("Browse files & directories") {
                                    path.append(AdiDestination.file(
                                        FileRoute(node: node.petname, path: "", isDirectory: true)))
                                }
                                Button("Refresh status") {
                                    Task { await telemetry.refresh(node.petname) }
                                }
                                Divider()
                                Button("Unpair", role: .destructive) {
                                    Task { await model.forget(node) }
                                }
                            }
                    }
                } header: {
                    Text("Machines")
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                        .textCase(nil)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .refreshable {
                await model.refresh()
                await telemetry.refresh(model.nodes)
            }
        }
    }

    /// Top fleet stats row (§6 Stats: up to three numbers, no boxes, one detail line under them).
    private var fleetSummaryHeader: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 28) {
                stat(
                    value: "\(onlineCount)/\(model.nodes.count)",
                    label: "Online",
                    dot: onlineCount == model.nodes.count ? ADI.ok : (onlineCount > 0 ? ADI.warn : ADI.err)
                )
                stat(
                    value: "\(liveRunsCount)",
                    label: "Live runs",
                    dot: liveRunsCount > 0 ? ADI.accent : nil
                )
                stat(
                    value: "\(totalPeersCount)",
                    label: "Peers",
                    dot: nil
                )
                Spacer(minLength: 0)
            }

            HStack(spacing: 8) {
                StatusDot(color: model.ready ? ADI.ok : ADI.warn)
                Text(model.ready ? "Relay ready" : "Connecting to relay…")
                    .font(ADI.TextStyle.label)
                    .foregroundStyle(ADI.ink2)
                if !model.key.isEmpty {
                    Text("·")
                        .foregroundStyle(ADI.ink3)
                    Text(shortOwnKey)
                        .font(ADI.mono(11.5))
                        .foregroundStyle(ADI.ink3)
                }
                Spacer(minLength: 8)
                Button {
                    guard !reconnecting else { return }
                    reconnecting = true
                    Task {
                        defer { reconnecting = false }
                        await model.networkChanged()
                        await telemetry.refresh(model.nodes)
                    }
                } label: {
                    HStack(spacing: 4) {
                        LucideIcon(icon: .refreshCw, size: .sm)
                        Text(reconnecting ? "Reconnecting…" : "Reconnect")
                    }
                }
                .buttonStyle(.adi(.quiet, .small))
                .disabled(reconnecting)
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 14)
        .background(ADI.bgSide)
    }

    private func stat(value: String, label: String, dot: Color?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                if let dot { StatusDot(color: dot) }
                Text(value)
                    .font(ADI.sans(20, .medium).monospacedDigit())
                    .foregroundStyle(ADI.ink)
            }
            Text(label)
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
        }
    }

    private func nodeControlRow(_ node: Node) -> some View {
        let info = telemetry.byNode[node.petname]
        let isLoading = telemetry.loading.contains(node.petname) && info == nil
        let statusColor: Color = {
            guard let info else { return ADI.ink3 }
            if !info.online { return ADI.err }
            return info.healthy ? ADI.ok : ADI.warn
        }()

        return VStack(alignment: .leading, spacing: 10) {
            NavigationLink(value: FleetRoute.node(node)) {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 8) {
                        StatusDot(color: statusColor)
                        Text(node.petname)
                            .font(ADI.sans(15.5, .semibold))
                            .foregroundStyle(ADI.ink)
                            .lineLimit(1)
                        if node.petname == model.justPaired {
                            Chip(text: "new")
                        }
                        if let version = info?.system?.version {
                            Text(version)
                                .font(ADI.mono(11.5))
                                .foregroundStyle(ADI.ink3)
                        }
                        Spacer(minLength: 8)
                        Text(node.shortKey)
                            .font(ADI.mono(11.5))
                            .foregroundStyle(ADI.ink3)
                    }

                    if isLoading {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text("Checking machine status…")
                                .font(ADI.TextStyle.small)
                                .foregroundStyle(ADI.ink3)
                        }
                    } else if let info, info.online {
                        HStack(spacing: 6) {
                            if info.totalServices > 0 {
                                Text("\(info.runningServices)/\(info.totalServices) services")
                                    .monospacedDigit()
                            }
                            if let mesh = info.mesh {
                                Text("·")
                                Text(mesh.running ? "Mesh on" : "Mesh off")
                                    .foregroundStyle(mesh.running ? ADI.ink2 : ADI.warn)
                            }
                            if !info.peers.isEmpty {
                                Text("·")
                                Text("\(info.peers.count) peers")
                                    .monospacedDigit()
                            }
                            if let runs = info.system?.liveRuns, runs > 0 {
                                Text("·")
                                Text("\(runs) live")
                                    .foregroundStyle(ADI.ink2)
                                    .monospacedDigit()
                            }
                        }
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                        .lineLimit(1)
                    } else if let failure = info?.failure {
                        Text(failure)
                            .font(ADI.TextStyle.small)
                            .foregroundStyle(ADI.err)
                            .lineLimit(2)
                    }

                    if node.renamedItself, let pending = node.pending_nickname {
                        Text("Now calls itself “\(pending)” (local name unchanged).")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                    }
                }
            }

            // Quick controls for this machine without opening a menu.
            HStack(spacing: 8) {
                Button {
                    path.append(FleetRoute.service(
                        node: node,
                        service: "app",
                        share: !model.granted("app", on: node),
                        path: "/"
                    ))
                } label: {
                    HStack(spacing: 5) {
                        LucideIcon(icon: .layoutGrid, size: .sm)
                        Text("Panel")
                    }
                }
                .buttonStyle(.adi(.normal, .small))

                Button {
                    path.append(AdiDestination.file(
                        FileRoute(node: node.petname, path: "", isDirectory: true)))
                } label: {
                    HStack(spacing: 5) {
                        LucideIcon(icon: .folder, size: .sm)
                        Text("Files")
                    }
                }
                .buttonStyle(.adi(.normal, .small))

                Button {
                    mintInvite(on: node)
                } label: {
                    HStack(spacing: 5) {
                        LucideIcon(icon: .qrCode, size: .sm)
                        Text("Invite")
                    }
                }
                .buttonStyle(.adi(.normal, .small))

                Spacer(minLength: 0)
            }
        }
        .padding(.vertical, 6)
    }

    private func mintInvite(on node: Node) {
        Task {
            do {
                let invite = try await NodeAPI(node: node.petname).mintFleetInvite()
                mintedInvite = MintedInviteSheetData(node: node.petname, invite: invite)
                await telemetry.refresh(node.petname)
            } catch {
                actionFailure = error.localizedDescription
            }
        }
    }

    /// Nothing paired yet: the empty state with the screen's one orange action.
    private var empty: some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .network, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text("No nodes yet")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text("Pair a machine to monitor its services, manage peers and grants, and mint invites from here.")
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
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Node Control Panel (per-machine management)

private struct NodeControlView: View {
    let node: Node
    let model: FleetModel
    let telemetry: FleetTelemetryStore
    let onOpenService: (String, String) -> Void
    let onOpenOtherService: () -> Void
    let onBrowseFiles: () -> Void
    let onUnpaired: () -> Void

    @State private var busy = false
    @State private var mintedInvite: FleetInviteDTO?
    @State private var addingGrantFor: FleetPeerDTO?
    @State private var grantText = "http:app"
    @State private var renamingPeer: FleetPeerDTO?
    @State private var renameText = ""
    @State private var confirmUnpairSelf = false
    @State private var confirmUnpairPeer: FleetPeerDTO?
    @State private var failure: String?
    @State private var copiedKey = false

    private var info: NodeTelemetry? { telemetry.byNode[node.petname] }

    var body: some View {
        List {
            // 1. Overview & quick controls
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        StatusDot(color: info?.online == true ? (info?.healthy == true ? ADI.ok : ADI.warn) : ADI.err)
                        Text(info?.online == true ? "Online" : "Unreachable")
                            .font(ADI.sans(14.5, .medium))
                            .foregroundStyle(ADI.ink)
                        if let version = info?.system?.version {
                            Chip(text: version)
                        }
                        Spacer()
                        Button {
                            Platform.copy(node.key)
                            copiedKey = true
                        } label: {
                            HStack(spacing: 4) {
                                Text(node.shortKey)
                                    .font(ADI.mono(12))
                                    .foregroundStyle(ADI.ink3)
                                LucideIcon(icon: copiedKey ? .check : .copy, size: .sm)
                                    .foregroundStyle(ADI.ink3)
                            }
                        }
                        .buttonStyle(.plain)
                    }

                    if let failure = info?.failure {
                        Note(icon: .triangleAlert, text: failure)
                    }

                    HStack(spacing: 8) {
                        Button {
                            mintInvite()
                        } label: {
                            HStack(spacing: 5) {
                                LucideIcon(icon: .qrCode, size: .sm)
                                Text("Mint invite")
                            }
                        }
                        .buttonStyle(.adi(.accent, .small))
                        .disabled(busy)

                        Button {
                            onOpenService("app", "/")
                        } label: {
                            HStack(spacing: 5) {
                                LucideIcon(icon: .layoutGrid, size: .sm)
                                Text("Panel")
                            }
                        }
                        .buttonStyle(.adi(.strong, .small))

                        Button {
                            onBrowseFiles()
                        } label: {
                            HStack(spacing: 5) {
                                LucideIcon(icon: .folder, size: .sm)
                                Text("Files")
                            }
                        }
                        .buttonStyle(.adi(.normal, .small))

                        if node.any_service {
                            Button {
                                onOpenOtherService()
                            } label: {
                                LucideIcon(icon: .ellipsis, size: .sm, label: "Open another service")
                            }
                            .buttonStyle(.adi(.normal, .small))
                        }
                    }
                }
                .padding(.vertical, 4)
                .adiRow()
            }

            // 2. Mesh gateway toggle
            if let mesh = info?.mesh {
                Section {
                    HStack(spacing: 10) {
                        StatusDot(color: mesh.running ? ADI.ok : ADI.ink3)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Mesh gateway")
                                .font(ADI.sans(14.5, .medium))
                                .foregroundStyle(ADI.ink)
                            Text(mesh.running ? "Accepting peer connections" : "Stopped")
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                        }
                        Spacer()
                        Button(mesh.running ? "Stop" : "Start") {
                            runAction {
                                if mesh.running {
                                    try await NodeAPI(node: node.petname).stopMesh()
                                } else {
                                    try await NodeAPI(node: node.petname).startMesh()
                                }
                            }
                        }
                        .buttonStyle(.adi(mesh.running ? .danger : .normal, .small))
                        .disabled(busy)
                    }
                    .padding(.vertical, 4)
                    .adiRow()
                } header: {
                    sectionHeader("Mesh")
                }
            }

            // 3. Services on this machine (DNS is read-only — never stopped/restarted)
            if let services = info?.system?.services, !services.isEmpty {
                Section {
                    ForEach(services) { svc in
                        HStack(alignment: .top, spacing: 10) {
                            StatusDot(color: svc.running ? ADI.ok : (svc.enabled ? ADI.warn : ADI.ink3))
                                .padding(.top, 6)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(svc.name)
                                    .font(ADI.sans(14.5, .medium))
                                    .foregroundStyle(ADI.ink)
                                Text(svc.detail)
                                    .font(ADI.TextStyle.small)
                                    .foregroundStyle(ADI.ink2)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer(minLength: 6)
                            if svc.id == "update" {
                                Button("Check") {
                                    runAction { try await NodeAPI(node: node.petname).checkUpdates() }
                                }
                                .buttonStyle(.adi(.quiet, .small))
                                .disabled(busy)
                            }
                        }
                        .padding(.vertical, 4)
                        .adiRow()
                    }
                } header: {
                    sectionHeader("Services")
                }
            }

            // 4. Paired peers & grants on this machine
            if let peers = info?.peers {
                Section {
                    if peers.isEmpty {
                        Text("No peers paired with \(node.petname) yet.")
                            .font(ADI.TextStyle.small)
                            .foregroundStyle(ADI.ink3)
                            .adiRow()
                    } else {
                        ForEach(peers) { peer in
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 8) {
                                    StatusDot(color: peer.active ? ADI.ok : ADI.ink3)
                                    Text(peer.petname)
                                        .font(ADI.sans(14.5, .medium))
                                        .foregroundStyle(ADI.ink)
                                    Chip(text: peer.role)
                                    Spacer(minLength: 6)
                                    Text(peer.shortKey)
                                        .font(ADI.mono(11.5))
                                        .foregroundStyle(ADI.ink3)
                                }

                                // Removable mono grant pills (§6 Grants)
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 6) {
                                        ForEach(peer.grants, id: \.self) { grant in
                                            HStack(spacing: 4) {
                                                Text(grant)
                                                    .font(ADI.mono(11.5))
                                                    .foregroundStyle(ADI.code)
                                                Button {
                                                    runAction {
                                                        try await NodeAPI(node: node.petname)
                                                            .removeFleetGrant(petname: peer.petname, grant: grant)
                                                    }
                                                } label: {
                                                    LucideIcon(icon: .x, size: .sm, label: "Revoke \(grant)")
                                                        .foregroundStyle(ADI.ink3)
                                                }
                                                .buttonStyle(.plain)
                                            }
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 3)
                                            .background(ADI.chip, in: Capsule())
                                        }
                                        Button {
                                            grantText = "http:app"
                                            addingGrantFor = peer
                                        } label: {
                                            HStack(spacing: 3) {
                                                LucideIcon(icon: .plus, size: .sm)
                                                Text("Grant")
                                                    .font(ADI.TextStyle.label)
                                            }
                                            .foregroundStyle(ADI.ink2)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 3)
                                            .background(ADI.bgRaise, in: Capsule())
                                            .overlay(Capsule().stroke(ADI.line, lineWidth: 1))
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                            .padding(.vertical, 4)
                            .adiRow()
                            .contextMenu {
                                Button("Add grant…") {
                                    grantText = "http:app"
                                    addingGrantFor = peer
                                }
                                Button("Rename…") {
                                    renameText = peer.petname
                                    renamingPeer = peer
                                }
                                Button("Copy peer key") {
                                    Platform.copy(peer.key)
                                }
                                Divider()
                                Button("Unpair peer", role: .destructive) {
                                    confirmUnpairPeer = peer
                                }
                            }
                        }
                    }
                } header: {
                    sectionHeader("Paired peers (\(peers.count))")
                }
            }

            // 5. Pending invites on this machine
            if let invites = info?.invites, !invites.isEmpty {
                Section {
                    ForEach(invites) { inv in
                        HStack(spacing: 10) {
                            LucideIcon(icon: .keyRound, size: .sm)
                                .foregroundStyle(ADI.ink3)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(inv.petname ?? "Any machine")
                                    .font(ADI.sans(14, .medium))
                                    .foregroundStyle(ADI.ink)
                                HStack(spacing: 6) {
                                    Text(inv.shortNonce)
                                        .font(ADI.mono(11.5))
                                    if let role = inv.role {
                                        Text("·")
                                        Text(role)
                                    }
                                    Text("· expires")
                                    Text(Date(timeIntervalSince1970: Double(inv.expires)),
                                         format: .relative(presentation: .named, unitsStyle: .abbreviated))
                                        .monospacedDigit()
                                }
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                            }
                            Spacer()
                            Button {
                                runAction {
                                    try await NodeAPI(node: node.petname).cancelFleetInvite(nonce: inv.nonce)
                                }
                            } label: {
                                LucideIcon(icon: .x, size: .sm, label: "Cancel invite")
                                    .foregroundStyle(ADI.ink3)
                            }
                            .buttonStyle(.adi(.quiet, .small))
                            .disabled(busy)
                        }
                        .padding(.vertical, 4)
                        .adiRow()
                    }
                } header: {
                    sectionHeader("Open invites (\(invites.count))")
                }
            }

            // 6. Danger zone
            Section {
                Button("Unpair \(node.petname) from this device", role: .destructive) {
                    confirmUnpairSelf = true
                }
                .buttonStyle(.adi(.danger, wide: true))
                .adiRow()
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ADI.bg)
        .adiHideTabBar()
        .navigationTitle(node.petname)
        .adiInlineTitle()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await telemetry.refresh(node.petname) }
                } label: {
                    LucideIcon(icon: .refreshCw, label: "Refresh")
                }
            }
        }
        .refreshable { await telemetry.refresh(node.petname) }
        .task { await telemetry.refresh(node.petname) }
        .sheet(item: $mintedInvite) { invite in
            MintedInviteSheet(nodeName: node.petname, invite: invite)
        }
        .alert(
            "Add grant for \(addingGrantFor?.petname ?? "")",
            isPresented: .init(get: { addingGrantFor != nil }, set: { if !$0 { addingGrantFor = nil } })
        ) {
            TextField("http:app or http:*", text: $grantText)
                .adiNoAutocap()
                .autocorrectionDisabled()
            Button("Add") {
                guard let peer = addingGrantFor else { return }
                let grant = grantText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !grant.isEmpty else { return }
                runAction {
                    try await NodeAPI(node: node.petname).addFleetGrant(petname: peer.petname, grant: grant)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Examples: http:app, http:*, http:<service>")
        }
        .alert(
            "Rename peer",
            isPresented: .init(get: { renamingPeer != nil }, set: { if !$0 { renamingPeer = nil } })
        ) {
            TextField("New name", text: $renameText)
                .adiNoAutocap()
                .autocorrectionDisabled()
            Button("Rename") {
                guard let peer = renamingPeer else { return }
                let to = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !to.isEmpty else { return }
                runAction {
                    try await NodeAPI(node: node.petname).renameFleetPeer(petname: peer.petname, to: to)
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog(
            "Unpair \(node.petname)?",
            isPresented: $confirmUnpairSelf,
            titleVisibility: .visible
        ) {
            Button("Unpair", role: .destructive) {
                Task {
                    await model.forget(node)
                    onUnpaired()
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Removes \(node.petname) and its password from this device.")
        }
        .confirmationDialog(
            "Unpair \(confirmUnpairPeer?.petname ?? "") from \(node.petname)?",
            isPresented: .init(get: { confirmUnpairPeer != nil }, set: { if !$0 { confirmUnpairPeer = nil } }),
            titleVisibility: .visible
        ) {
            if let peer = confirmUnpairPeer {
                Button("Unpair \(peer.petname)", role: .destructive) {
                    runAction { try await NodeAPI(node: node.petname).unpairFleetPeer(petname: peer.petname) }
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert(
            "Action failed",
            isPresented: .init(get: { failure != nil }, set: { if !$0 { failure = nil } })
        ) {
            Button("OK", role: .cancel) { failure = nil }
        } message: {
            Text(failure ?? "")
        }
    }

    private func sectionHeader(_ text: String) -> some View {
        Text(text)
            .font(ADI.TextStyle.label)
            .foregroundStyle(ADI.ink3)
            .textCase(nil)
    }

    private func mintInvite() {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                mintedInvite = try await NodeAPI(node: node.petname).mintFleetInvite()
                await telemetry.refresh(node.petname)
            } catch {
                failure = error.localizedDescription
            }
        }
    }

    private func runAction(_ work: @escaping () async throws -> Void) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                try await work()
                await telemetry.refresh(node.petname)
            } catch {
                failure = error.localizedDescription
            }
        }
    }
}

// MARK: - Minted Invite Sheet

private struct MintedInviteSheetData: Identifiable {
    let node: String
    let invite: FleetInviteDTO
    var id: String { "\(node)/\(invite.token)" }
}

private struct MintedInviteSheet: View {
    let nodeName: String
    let invite: FleetInviteDTO

    @Environment(\.dismiss) private var dismiss
    @State private var copiedCommand = false
    @State private var copiedToken = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text("Run this single-use command on the machine you want to pair with \(nodeName), or paste the token into another adi Fleet app.")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink2)

                    VStack(alignment: .leading, spacing: 8) {
                        Text("Join command")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        Text(invite.joinCommand)
                            .font(ADI.mono(12))
                            .foregroundStyle(ADI.code)
                            .lineLimit(5)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .adiCodeBlock()
                    }

                    HStack(spacing: 10) {
                        Button {
                            Platform.copy(invite.joinCommand)
                            copiedCommand = true
                        } label: {
                            HStack(spacing: 6) {
                                LucideIcon(icon: copiedCommand ? .check : .copy, size: .sm)
                                Text(copiedCommand ? "Copied command" : "Copy command")
                            }
                        }
                        .buttonStyle(.adi(.accent, wide: true))

                        Button {
                            Platform.copy(invite.token)
                            copiedToken = true
                        } label: {
                            HStack(spacing: 6) {
                                LucideIcon(icon: copiedToken ? .check : .clipboard, size: .sm)
                                Text(copiedToken ? "Copied" : "Token")
                            }
                        }
                        .buttonStyle(.adi(.normal))
                    }

                    Note(
                        icon: .clock,
                        text: "Valid for \(max(1, invite.ttlSecs / 60)) minutes, single use only."
                    )
                }
                .padding(20)
            }
            .background(ADI.bg)
            .navigationTitle("Invite to \(nodeName)")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 340)
        #endif
    }
}

// MARK: - Routes & AnyServiceView

private enum FleetRoute: Hashable {
    case node(Node)
    case service(node: Node, service: String, share: Bool, path: String)
    case anyService(node: Node)
}

/// For a node that granted `http:*`: ask which service, since nothing on the wire can list them.
private struct AnyServiceView: View {
    let node: Node
    let model: FleetModel
    @State private var service = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Service on \(node.petname)")
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
            TextField("service label", text: $service)
                .adiNoAutocap()
                .autocorrectionDisabled()
                .font(ADI.mono(16))
                .foregroundStyle(ADI.ink)
                .adiField()
            Text("The label a service has on the node — what it answers to as <label>.adi there. This node granted every one of them, and the mesh has no way to list them, so it has to be named.")
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink3)
                .fixedSize(horizontal: false, vertical: true)
            NavigationLink {
                ServiceView(node: node, service: service, model: model)
            } label: {
                Text("Open")
            }
            .buttonStyle(.adi(.accent, wide: true))
            .disabled(service.isEmpty)
            .padding(.top, 8)
            Spacer()
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(ADI.bg)
        .navigationTitle(node.petname)
        .adiInlineTitle()
    }
}
