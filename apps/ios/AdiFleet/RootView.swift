import SwiftUI

/// The app's top-level navigation: native `TabView` on iOS, native `NavigationSplitView` sidebar
/// on macOS, sharing the exact same models and feature views.
struct RootView: View {
    enum Tab: Hashable {
        case apps, chats, notifications, awaits, tasks, knowledge, fleet
    }

    @State private var model = FleetModel()
    @State private var telemetry = FleetTelemetryStore()
    @State private var chats = ChatStore()
    @State private var notifications = NotificationStore()
    @State private var tasks = TaskStore()
    @State private var knowledge = KnowledgeStore()
    @State private var siblingBusy = false
    @State private var dismissedSiblingAlerts: Set<String> = []
    #if os(macOS)
    @State private var tab = Tab.chats
    #else
    @State private var tab = Tab.apps
    #endif
    @State private var startingChat = false
    /// A Home Screen shortcut waiting for the fleet to load. See `ContentView.open`.
    @State private var link: PendingLink?

    @Environment(\.scenePhase) private var scenePhase
    /// Watches for the device changing network while the app is open — see `NetworkChangeWatcher`.
    @State private var network = NetworkChangeWatcher()
    /// When the app went to the background, until it is back.
    @State private var leftAt: Date?

    init() {
        #if DEBUG
        if let initial = ProcessInfo.processInfo.environment["ADI_DEV_TAB"]?.lowercased() {
            switch initial {
            case "apps": _tab = State(initialValue: .apps)
            case "chats": _tab = State(initialValue: .chats)
            case "notifications", "alerts": _tab = State(initialValue: .notifications)
            case "tasks": _tab = State(initialValue: .tasks)
            case "knowledge": _tab = State(initialValue: .knowledge)
            case "fleet": _tab = State(initialValue: .fleet)
            default: break
            }
        }
        #endif
        #if os(iOS)
        // The tab bar is UIKit's, like the navigation bar: chrome on `--bg-side` over a hairline,
        // the chosen tab in ink and the other dimmed — never the accent (§2.4).
        let bar = UITabBarAppearance()
        bar.configureWithOpaqueBackground()
        bar.backgroundColor = UIColor(ADI.bgSide)
        bar.shadowColor = UIColor(ADI.line)
        for item in [bar.stackedLayoutAppearance, bar.inlineLayoutAppearance, bar.compactInlineLayoutAppearance] {
            item.normal.iconColor = UIColor(ADI.ink3)
            item.normal.titleTextAttributes = [
                .font: ADI.uiFont(11, .regular), .foregroundColor: UIColor(ADI.ink3),
            ]
            item.selected.iconColor = UIColor(ADI.ink)
            item.selected.titleTextAttributes = [
                .font: ADI.uiFont(11, .medium), .foregroundColor: UIColor(ADI.ink),
            ]
        }
        UITabBar.appearance().standardAppearance = bar
        UITabBar.appearance().scrollEdgeAppearance = bar
        #endif
    }

    var body: some View {
        shell
            .overlay(alignment: .top) {
                incomingSiblingBanner
            }
            .task { await model.start() }
            .task(id: TelemetryPoll(front: scenePhase == .active, nodes: model.nodes.map(\.petname))) {
                guard scenePhase == .active, !model.nodes.isEmpty else { return }
                while !Task.isCancelled {
                    await telemetry.refresh(model.nodes)
                    try? await Task.sleep(for: .seconds(10))
                }
            }
            .task(id: TelemetryPoll(front: scenePhase == .active, nodes: model.nodes.map(\.petname))) {
                guard scenePhase == .active, !model.nodes.isEmpty else { return }
                while !Task.isCancelled {
                    await notifications.refresh(model.nodes)
                    try? await Task.sleep(for: .seconds(10))
                }
            }
            .onChange(of: scenePhase) { _, phase in
                switch phase {
                case .background:
                    if leftAt == nil { leftAt = Date() }
                case .active:
                    guard let left = leftAt else { return }
                    leftAt = nil
                    Task { await model.resume(after: Date().timeIntervalSince(left)) }
                default:
                    break
                }
            }
            .task { network.start { await model.networkChanged() } }
            .task(id: Retry(front: scenePhase == .active, unreachable: model.unreachable)) {
                guard scenePhase == .active, !model.unreachable.isEmpty else { return }
                var pause = Duration.seconds(4)
                while !Task.isCancelled {
                    try? await Task.sleep(for: pause)
                    guard !Task.isCancelled else { return }
                    await model.retryUnreachable()
                    pause = min(pause * 2, .seconds(30))
                }
            }
            .onOpenURL { url in
                if let target = HomeScreenLink.parse(url) {
                    link = PendingLink(node: target.node, service: target.service)
                    tab = .fleet
                } else if let target = HomeScreenLink.parseAppLink(url) {
                    if target.path == "/notifications" {
                        tab = .notifications
                    } else {
                        link = PendingLink(node: target.node, service: "app", path: target.path)
                        tab = .fleet
                    }
                }
            }
    }

    @ViewBuilder
    private var shell: some View {
        #if os(iOS)
        TabView(selection: $tab) {
            AppsView(model: model) {
                tab = .chats
                startingChat = true
            }
            .tabItem {
                Image(uiImage: Lucide.layoutGrid.tabImage)
                Text("Apps")
            }
            .tag(Tab.apps)

            ChatsView(model: model, store: chats, tasks: tasks, knowledge: knowledge, starting: $startingChat)
                .tabItem {
                    Image(uiImage: Lucide.messageSquare.tabImage)
                    Text("Chats")
                }
                .tag(Tab.chats)

            NotificationsView(model: model, store: notifications, chats: chats, tasks: tasks, knowledge: knowledge)
                .tabItem {
                    Image(uiImage: Lucide.bell.tabImage)
                    Text("Alerts")
                }
                .badge(notifications.unreadCount)
                .tag(Tab.notifications)

            TasksView(model: model, chats: chats, store: tasks, knowledge: knowledge)
                .tabItem {
                    Image(uiImage: Lucide.listTree.tabImage)
                    Text("Tasks")
                }
                .tag(Tab.tasks)

            KnowledgeView(model: model, chats: chats, tasks: tasks, store: knowledge)
                .tabItem {
                    Image(uiImage: Lucide.bookOpen.tabImage)
                    Text("Knowledge")
                }
                .tag(Tab.knowledge)

            ContentView(model: model, telemetry: telemetry, chats: chats, tasks: tasks, knowledge: knowledge, pending: $link)
                .tabItem {
                    Image(uiImage: Lucide.network.tabImage)
                    Text("Fleet")
                }
                .tag(Tab.fleet)
        }
        #else
        NavigationSplitView {
            macSidebar
                .navigationSplitViewColumnWidth(min: 196, ideal: 224, max: 272)
        } detail: {
            detailView
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(ADI.bg)
        }
        .background(ADI.bgSide)
        #endif
    }

    #if os(macOS)
    private var macSidebar: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text("adi Fleet")
                        .font(ADI.TextStyle.wordmark)
                        .foregroundStyle(ADI.ink)
                    Spacer()
                    if !model.nodes.isEmpty {
                        StatusDot(color: model.unreachable.isEmpty ? ADI.ok : ADI.warn)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.top, 12)
                .padding(.bottom, 8)

                sidebarRow(.chats, icon: .messageSquare, title: "Chats", count: chats.chats.count)
                sidebarRow(
                    .notifications,
                    icon: .bell,
                    title: "Notifications",
                    count: notifications.unreadCount,
                    dot: notifications.hasUnreadError ? ADI.err : (notifications.attentionCount > 0 ? ADI.warn : nil)
                )
                sidebarRow(
                    .awaits,
                    icon: .clock,
                    title: "Awaits",
                    count: chats.allAwaits.count,
                    dot: chats.allAwaits.contains { $0.item.adiReport != nil || $0.item.mcpAuth != nil } ? ADI.warn : nil
                )
                sidebarRow(
                    .tasks,
                    icon: .listTree,
                    title: "Tasks",
                    count: tasks.items.filter { $0.uiStatus == "open" || $0.uiStatus == "blocked" }.count
                )
                sidebarRow(.knowledge, icon: .bookOpen, title: "Knowledge", count: knowledge.bases.count)
                sidebarRow(.apps, icon: .layoutGrid, title: "Apps")
                sidebarRow(.fleet, icon: .network, title: "Fleet", count: model.nodes.count)

                if !chats.folders.isEmpty {
                    Hairline().padding(.vertical, 8)
                    Text("Folders")
                        .font(ADI.TextStyle.label)
                        .foregroundStyle(ADI.ink3)
                        .padding(.horizontal, 12)
                        .padding(.bottom, 4)

                    ForEach(chats.folders) { folder in
                        let selected = tab == .chats && chats.activeFolderID == folder.id
                        let count = chats.chats.filter { chats.matchesFolder(folder, chat: $0) }.count
                        Button {
                            chats.activeFolderID = folder.id
                            tab = .chats
                        } label: {
                            HStack(spacing: 8) {
                                LucideIcon(icon: folder.lucideIcon, size: .md)
                                    .foregroundStyle(selected ? ADI.ink : ADI.ink3)
                                Text(folder.name)
                                    .font(ADI.sans(13.5, selected ? .medium : .regular))
                                    .foregroundStyle(selected ? ADI.ink : ADI.ink2)
                                    .lineLimit(1)
                                Spacer(minLength: 6)
                                if count > 0 {
                                    Text("\(count)")
                                        .font(ADI.TextStyle.label.monospacedDigit())
                                        .foregroundStyle(ADI.ink3)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(selected ? ADI.bgActive : Color.clear, in: RoundedRectangle(cornerRadius: ADI.Radius.md))
                            .contentShape(RoundedRectangle(cornerRadius: ADI.Radius.md))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 16)
        }
        .background(ADI.bgSide)
    }

    private func sidebarRow(
        _ target: Tab,
        icon: Lucide,
        title: String,
        count: Int = 0,
        dot: Color? = nil
    ) -> some View {
        let selected = tab == target && (target != .chats || chats.activeFolderID == nil)
        return Button {
            if target == .chats { chats.activeFolderID = nil }
            tab = target
        } label: {
            HStack(spacing: 8) {
                LucideIcon(icon: icon, size: .md)
                    .foregroundStyle(selected ? ADI.ink : ADI.ink3)
                Text(title)
                    .font(ADI.sans(13.5, selected ? .medium : .regular))
                    .foregroundStyle(selected ? ADI.ink : ADI.ink2)
                Spacer(minLength: 6)
                if let dot { StatusDot(color: dot) }
                if count > 0 {
                    Text("\(count)")
                        .font(ADI.TextStyle.label.monospacedDigit())
                        .foregroundStyle(ADI.ink3)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(selected ? ADI.bgActive : Color.clear, in: RoundedRectangle(cornerRadius: ADI.Radius.md))
            .contentShape(RoundedRectangle(cornerRadius: ADI.Radius.md))
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var detailView: some View {
        switch tab {
        case .apps:
            AppsView(model: model) {
                tab = .chats
                startingChat = true
            }
        case .chats:
            ChatsView(model: model, store: chats, tasks: tasks, knowledge: knowledge, starting: $startingChat)
        case .notifications:
            NotificationsView(model: model, store: notifications, chats: chats, tasks: tasks, knowledge: knowledge)
        case .awaits:
            AwaitsView(model: model, store: chats, tasks: tasks, knowledge: knowledge)
        case .tasks:
            TasksView(model: model, chats: chats, store: tasks, knowledge: knowledge)
        case .knowledge:
            KnowledgeView(model: model, chats: chats, tasks: tasks, store: knowledge)
        case .fleet:
            ContentView(model: model, telemetry: telemetry, chats: chats, tasks: tasks, knowledge: knowledge, pending: $link)
        }
    }
    #endif

    private struct PendingSiblingAlert: Identifiable {
        let node: String
        let localNickname: String
        let request: SiblingRequestDTO
        var id: String { "\(node):\(request.id)" }
    }

    private var pendingSiblingAlerts: [PendingSiblingAlert] {
        var out: [PendingSiblingAlert] = []
        for node in model.nodes {
            guard let sib = telemetry.byNode[node.petname]?.siblings else { continue }
            for req in sib.incoming {
                let alert = PendingSiblingAlert(
                    node: node.petname,
                    localNickname: sib.localNickname,
                    request: req
                )
                if !dismissedSiblingAlerts.contains(alert.id) {
                    out.append(alert)
                }
            }
        }
        return out
    }

    @ViewBuilder
    private var incomingSiblingBanner: some View {
        if let first = pendingSiblingAlerts.first {
            let fromLabel = first.request.from == "local"
                ? (first.localNickname.isEmpty ? "This machine" : first.localNickname)
                : first.request.from
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 8) {
                    StatusDot(color: ADI.warn)
                        .padding(.top, 5)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Sibling account confirmation")
                            .font(ADI.sans(13.5, .semibold))
                            .foregroundStyle(ADI.ink)
                        Text("\(fromLabel) on \(first.node) wants to link as your sibling account.")
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 4)
                    Button {
                        dismissedSiblingAlerts.insert(first.id)
                    } label: {
                        LucideIcon(icon: .x, size: .sm, label: "Dismiss")
                            .foregroundStyle(ADI.ink3)
                    }
                    .buttonStyle(.plain)
                }
                HStack(spacing: 8) {
                    Button("Confirm") {
                        respondSibling(first, confirm: true)
                    }
                    .buttonStyle(.adi(.accent, .small))
                    .disabled(siblingBusy)
                    Button("Decline") {
                        respondSibling(first, confirm: false)
                    }
                    .buttonStyle(.adi(.quiet, .small))
                    .disabled(siblingBusy)
                    Spacer()
                }
            }
            .padding(12)
            .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: ADI.Radius.lg))
            .overlay(
                RoundedRectangle(cornerRadius: ADI.Radius.lg)
                    .stroke(ADI.lineStrong, lineWidth: 1)
            )
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .frame(maxWidth: 420)
        }
    }

    private func respondSibling(_ alert: PendingSiblingAlert, confirm: Bool) {
        guard !siblingBusy else { return }
        siblingBusy = true
        Task {
            defer { siblingBusy = false }
            let api = NodeAPI(node: alert.node)
            if let updated = try? (confirm
                ? await api.confirmSibling(from: alert.request.from)
                : await api.cancelSibling(other: alert.request.from))
            {
                telemetry.setSiblings(updated, for: alert.node)
                await chats.refresh(alert.node)
            }
        }
    }
}

private struct TelemetryPoll: Equatable {
    let front: Bool
    let nodes: [String]
}

/// What the retry of unreachable machines hangs on: restarted whenever either half changes.
private struct Retry: Equatable {
    let front: Bool
    let unreachable: Set<String>
}

/// A Home Screen shortcut or `adi://` deep link's target, held until the target node is known.
struct PendingLink: Equatable {
    let node: String?
    let service: String
    var path: String = "/"
}

#if os(iOS)
extension Lucide {
    /// The icon as a template image, for the one place SwiftUI will not take a view: a tab item.
    var tabImage: UIImage {
        let size = CGSize(width: 24, height: 24)
        let path = LucideMarkup.path(for: self).cgPath
        return UIGraphicsImageRenderer(size: size).image { context in
            let cg = context.cgContext
            cg.addPath(path)
            cg.setLineWidth(1.5)
            cg.setLineCap(.round)
            cg.setLineJoin(.round)
            cg.setStrokeColor(UIColor.white.cgColor)
            cg.strokePath()
        }
        .withRenderingMode(.alwaysTemplate)
    }
}
#endif
