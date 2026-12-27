import CoreImage
import CoreImage.CIFilterBuiltins
import SwiftUI

#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// The Fleet Control Panel: live health, services, mesh state, and pairing code generation across
/// every machine this device is paired with — without duplicating the Apps grid.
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
                        LucideIcon(icon: .plus, label: "Pair a node")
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
                        chats: chats,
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

    private var headerDotColor: Color {
        if !model.ready { return ADI.warn }
        if onlineCount == model.nodes.count { return ADI.ok }
        return onlineCount > 0 ? ADI.warn : ADI.err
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

    /// Compact single-line fleet status bar: online count + relay readiness + reconnect action.
    private var fleetSummaryHeader: some View {
        HStack(spacing: 8) {
            StatusDot(color: headerDotColor)
            Text("\(onlineCount)/\(model.nodes.count) online")
                .font(ADI.sans(13.5, .medium).monospacedDigit())
                .foregroundStyle(ADI.ink)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
            Text("·")
                .foregroundStyle(ADI.ink3)
            Text(model.ready ? "Relay ready" : "Connecting…")
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
                .lineLimit(1)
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
                        .lineLimit(1)
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .buttonStyle(.adi(.quiet, .small))
            .layoutPriority(1)
            .disabled(reconnecting)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
        .background(ADI.bgSide)
    }

    private func nodeControlRow(_ node: Node) -> some View {
        let info = telemetry.byNode[node.petname]
        let isLoading = telemetry.loading.contains(node.petname) && info == nil
        let statusColor: Color = {
            guard let info else { return ADI.ink3 }
            if !info.online { return ADI.err }
            return info.healthy ? ADI.ok : ADI.warn
        }()

        return NavigationLink(value: FleetRoute.node(node)) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    StatusDot(color: statusColor)
                    Text(node.petname)
                        .font(ADI.sans(15.5, .semibold))
                        .foregroundStyle(ADI.ink)
                        .lineLimit(1)
                    if node.petname == model.justPaired {
                        Chip(text: "new")
                    }
                    if let pending = info?.pendingSiblingRequests, pending > 0 {
                        Chip(text: pending == 1 ? "1 sibling confirm" : "\(pending) sibling confirms")
                    }
                    Spacer(minLength: 8)
                    if isLoading {
                        ProgressView().controlSize(.mini)
                    } else if let info, info.online {
                        if info.totalServices > 0 {
                            Text("\(info.runningServices)/\(info.totalServices) services")
                                .font(ADI.TextStyle.small.monospacedDigit())
                                .foregroundStyle(ADI.ink3)
                        } else {
                            let grantedCount = max(
                                node.services.count,
                                (model.dashboards[node.petname] ?? []).filter { $0.service != nil }.count
                            )
                            Text(grantedCount > 0 ? "\(grantedCount) services" : "Online")
                                .font(ADI.TextStyle.small.monospacedDigit())
                                .foregroundStyle(ADI.ink3)
                        }
                    } else if info != nil, info?.online == false {
                        Text("Offline")
                            .font(ADI.TextStyle.small)
                            .foregroundStyle(ADI.err)
                    }
                }
                if node.renamedItself, let pending = node.pending_nickname {
                    Text("Now calls itself “\(pending)” (local name unchanged).")
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                } else if let sib = info?.siblings, sib.isGrouped {
                    Text("Siblings: \(sib.siblings.map { sib.displayName(for: $0) }.joined(separator: " · "))")
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                        .lineLimit(1)
                }
            }
            .padding(.vertical, 6)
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
            Text("Pair a machine to monitor its services and generate pairing codes from here.")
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
    let chats: ChatStore
    let telemetry: FleetTelemetryStore
    let onOpenService: (String, String) -> Void
    let onOpenOtherService: () -> Void
    let onBrowseFiles: () -> Void
    let onUnpaired: () -> Void

    @State private var busy = false
    @State private var generatedCode: FleetInviteDTO?
    @State private var confirmUnpairSelf = false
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
                        } else if let uptime = info?.health?.uptimeText {
                            Text(uptime)
                                .font(ADI.TextStyle.label.monospacedDigit())
                                .foregroundStyle(ADI.ink3)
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
                        if info?.canGenerateCode == true {
                            Button {
                                generateCode()
                            } label: {
                                HStack(spacing: 5) {
                                    LucideIcon(icon: .qrCode, size: .sm)
                                    Text("Generate code")
                                }
                            }
                            .buttonStyle(.adi(.accent, .small))
                            .disabled(busy)
                        }

                        Button {
                            onOpenService("app", "/")
                        } label: {
                            HStack(spacing: 5) {
                                LucideIcon(icon: .layoutGrid, size: .sm)
                                Text("Panel")
                            }
                        }
                        .buttonStyle(.adi(info?.canGenerateCode == true ? .strong : .normal, .small))

                        if info?.canReadFiles == true {
                            Button {
                                onBrowseFiles()
                            } label: {
                                HStack(spacing: 5) {
                                    LucideIcon(icon: .folder, size: .sm)
                                    Text("Files")
                                }
                            }
                            .buttonStyle(.adi(.normal, .small))
                        }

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

            // 2. Sibling accounts (2-machine confirmation)
            if let sib = info?.siblings {
                siblingsSection(sib)
            }

            // 3. Mesh status (read-only while running; only Start if stopped & permitted)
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
                        if !mesh.running, info?.canManageMesh == true {
                            Button("Start") {
                                runAction { try await NodeAPI(node: node.petname).startMesh() }
                            }
                            .buttonStyle(.adi(.normal, .small))
                            .disabled(busy)
                        }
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
                            if svc.id == "update", info?.canCheckUpdates == true {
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

            // 4. Danger zone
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
        .sheet(item: $generatedCode) { invite in
            GeneratedCodeSheet(nodeName: node.petname, invite: invite)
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
        .alert(
            "Action failed",
            isPresented: .init(get: { failure != nil }, set: { if !$0 { failure = nil } })
        ) {
            Button("OK", role: .cancel) { failure = nil }
        } message: {
            Text(failure ?? "")
        }
    }

    @ViewBuilder
    private func siblingsSection(_ sib: SiblingsMeDTO) -> some View {
        let availableCandidates = sib.candidates.filter { candidate in
            !sib.outgoing.contains(where: { $0.to == candidate.id })
                && !sib.incoming.contains(where: { $0.from == candidate.id })
        }
        Section {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Text("You are \(sib.displayName(for: sib.selfId))")
                        .font(ADI.sans(13.5, .medium))
                        .foregroundStyle(ADI.ink)
                    Spacer()
                    if sib.isGrouped {
                        Chip(text: "\(sib.siblings.count) linked")
                    }
                }
                Text("Link machines that belong to you. Both machines must confirm; chats, awaits, rooms, and unread state then sync across siblings while config stays per machine.")
                    .font(ADI.TextStyle.label)
                    .foregroundStyle(ADI.ink3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 4)
            .adiRow()

            ForEach(sib.incoming) { req in
                HStack(spacing: 10) {
                    StatusDot(color: ADI.warn)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(sib.displayName(for: req.from))
                            .font(ADI.sans(14.5, .medium))
                            .foregroundStyle(ADI.ink)
                        Text("Wants to link as your sibling account")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                    }
                    Spacer(minLength: 6)
                    Button("Decline") {
                        runSiblingAction { try await NodeAPI(node: node.petname).cancelSibling(other: req.from) }
                    }
                    .buttonStyle(.adi(.quiet, .small))
                    .disabled(busy)
                    Button("Confirm") {
                        runSiblingAction { try await NodeAPI(node: node.petname).confirmSibling(from: req.from) }
                    }
                    .buttonStyle(.adi(.strong, .small))
                    .disabled(busy)
                }
                .padding(.vertical, 4)
                .adiRow()
            }

            if sib.isGrouped {
                ForEach(sib.siblings, id: \.self) { member in
                    HStack(spacing: 10) {
                        StatusDot(color: ADI.ok)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(sib.displayName(for: member))
                                    .font(ADI.sans(14.5, .medium))
                                    .foregroundStyle(ADI.ink)
                                if member == sib.selfId {
                                    Chip(text: "you")
                                }
                            }
                            Text("Grouped as me")
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                        }
                        Spacer(minLength: 6)
                        Button("Unlink") {
                            runSiblingAction { try await NodeAPI(node: node.petname).unlinkSibling(member: member) }
                        }
                        .buttonStyle(.adi(.quiet, .small))
                        .disabled(busy)
                    }
                    .padding(.vertical, 4)
                    .adiRow()
                }
            }

            ForEach(sib.outgoing) { req in
                HStack(spacing: 10) {
                    StatusDot(color: ADI.ink3)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(sib.displayName(for: req.to))
                            .font(ADI.sans(14.5, .medium))
                            .foregroundStyle(ADI.ink)
                        Text("Waiting for confirmation on \(req.to)")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                    }
                    Spacer(minLength: 6)
                    Button("Cancel") {
                        runSiblingAction { try await NodeAPI(node: node.petname).cancelSibling(other: req.to) }
                    }
                    .buttonStyle(.adi(.quiet, .small))
                    .disabled(busy)
                }
                .padding(.vertical, 4)
                .adiRow()
            }

            ForEach(availableCandidates) { candidate in
                HStack(spacing: 10) {
                    LucideIcon(icon: candidate.isLocal ? .monitor : .user, size: .sm)
                        .foregroundStyle(ADI.ink3)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(sib.displayName(for: candidate.id))
                            .font(ADI.sans(14.5, .regular))
                            .foregroundStyle(ADI.ink)
                        if !candidate.isLocal, candidate.label != candidate.id {
                            Text(candidate.label)
                                .font(ADI.TextStyle.label)
                                .foregroundStyle(ADI.ink3)
                        }
                    }
                    Spacer(minLength: 6)
                    Button {
                        runSiblingAction { try await NodeAPI(node: node.petname).requestSibling(target: candidate.id) }
                    } label: {
                        HStack(spacing: 4) {
                            LucideIcon(icon: .link, size: .sm)
                            Text("Link")
                        }
                    }
                    .buttonStyle(.adi(.normal, .small))
                    .disabled(busy)
                }
                .padding(.vertical, 4)
                .adiRow()
            }
        } header: {
            sectionHeader("Sibling accounts")
        }
    }

    private func runSiblingAction(_ work: @escaping () async throws -> SiblingsMeDTO) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let updated = try await work()
                telemetry.setSiblings(updated, for: node.petname)
                await chats.refresh(node.petname)
            } catch {
                failure = error.localizedDescription
            }
        }
    }

    private func sectionHeader(_ text: String) -> some View {
        Text(text)
            .font(ADI.TextStyle.label)
            .foregroundStyle(ADI.ink3)
            .textCase(nil)
    }

    private func generateCode() {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                generatedCode = try await NodeAPI(node: node.petname).generatePairingCode()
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

// MARK: - Generated Pairing Code Sheet (QR + Copy)

private struct GeneratedCodeSheet: View {
    let nodeName: String
    let invite: FleetInviteDTO

    @Environment(\.dismiss) private var dismiss
    @State private var copiedCommand = false
    @State private var copiedToken = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text("Scan this code from another adi Fleet app, or run the command on a machine you want to pair with \(nodeName).")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink2)

                    if let qr = QRCodeImage.render(invite.token) {
                        HStack {
                            Spacer()
                            qr
                                .interpolation(.none)
                                .resizable()
                                .scaledToFit()
                                .frame(width: 220, height: 220)
                                .padding(16)
                                .background(Color.white, in: RoundedRectangle(cornerRadius: ADI.Radius.lg))
                            Spacer()
                        }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("Join command")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                        Text(invite.joinCommand)
                            .font(ADI.mono(12))
                            .foregroundStyle(ADI.code)
                            .lineLimit(4)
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
            .navigationTitle("Pairing code · \(nodeName)")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 520)
        #endif
    }
}

private enum QRCodeImage {
    private static let context = CIContext()

    static func render(_ payload: String) -> Image? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(payload.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage,
              let cgImage = context.createCGImage(output, from: output.extent)
        else { return nil }
        #if canImport(UIKit)
        return Image(uiImage: UIImage(cgImage: cgImage))
        #else
        return Image(nsImage: NSImage(cgImage: cgImage, size: NSSize(width: cgImage.width, height: cgImage.height)))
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
