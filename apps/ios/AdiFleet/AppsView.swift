import SwiftUI

// MARK: - Persistent Home Layout (order, folders, hidden apps)

struct AppFolder: Codable, Identifiable, Equatable, Hashable {
    var id: String
    var name: String
    /// App keys (`<node>/<app.id>`) inside this folder, in display order.
    var appKeys: [String]
}

@MainActor
@Observable
final class AppsLayoutStore {
    private static let storageKey = "apps.layout.v1"

    private struct Snapshot: Codable {
        var order: [String]
        var folders: [AppFolder]
        var hidden: [String]
    }

    /// Ordered top-level item IDs (`app:<node>/<id>` or `folder:<folderID>`).
    private(set) var order: [String] = []
    private(set) var folders: [AppFolder] = []
    private(set) var hidden: Set<String> = []
    /// Optional machine filter (`nil` = All machines).
    var selectedNode: String? = nil
    var showHidden = false

    init() {
        load()
    }

    var isCustomized: Bool {
        !order.isEmpty || !folders.isEmpty || !hidden.isEmpty
    }

    func folderContaining(appKey: String) -> AppFolder? {
        folders.first { $0.appKeys.contains(appKey) }
    }

    func folder(id: String) -> AppFolder? {
        folders.first { $0.id == id }
    }

    func move(draggedID: String, before targetID: String, currentIDs: [String]) {
        guard draggedID != targetID else { return }
        var next = currentIDs
        guard let from = next.firstIndex(of: draggedID),
              let to = next.firstIndex(of: targetID)
        else { return }
        let moved = next.remove(at: from)
        next.insert(moved, at: to)
        // Preserve any off-screen/filtered IDs after the reordered visible items.
        let visibleSet = Set(next)
        let tail = order.filter { !visibleSet.contains($0) }
        order = next + tail
        save()
    }

    func moveToFront(_ itemID: String, currentIDs: [String]) {
        var next = currentIDs.filter { $0 != itemID }
        next.insert(itemID, at: 0)
        let visibleSet = Set(next)
        let tail = order.filter { !visibleSet.contains($0) }
        order = next + tail
        save()
    }

    @discardableResult
    func createFolder(name: String, initialAppKey: String? = nil) -> AppFolder {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = trimmed.isEmpty ? "Folder" : String(trimmed.prefix(32))
        let id = "f-\(UUID().uuidString.prefix(8).lowercased())"
        var keys: [String] = []
        if let initialAppKey {
            removeAppFromAllFolders(initialAppKey)
            keys.append(initialAppKey)
        }
        let folder = AppFolder(id: id, name: finalName, appKeys: keys)
        folders.append(folder)
        let folderItemID = "folder:\(id)"
        if let initialAppKey, let idx = order.firstIndex(of: "app:\(initialAppKey)") {
            order[idx] = folderItemID
        } else {
            order.insert(folderItemID, at: 0)
        }
        save()
        return folder
    }

    func renameFolder(_ id: String, to name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let idx = folders.firstIndex(where: { $0.id == id }) else { return }
        folders[idx].name = String(trimmed.prefix(32))
        save()
    }

    func deleteFolder(_ id: String) {
        guard let idx = folders.firstIndex(where: { $0.id == id }) else { return }
        let released = folders[idx].appKeys
        folders.remove(at: idx)
        if let pos = order.firstIndex(of: "folder:\(id)") {
            order.remove(at: pos)
            for (offset, key) in released.enumerated() {
                order.insert("app:\(key)", at: pos + offset)
            }
        }
        save()
    }

    func addApp(_ appKey: String, toFolder folderID: String) {
        removeAppFromAllFolders(appKey)
        guard let idx = folders.firstIndex(where: { $0.id == folderID }) else { return }
        if !folders[idx].appKeys.contains(appKey) {
            folders[idx].appKeys.append(appKey)
        }
        order.removeAll { $0 == "app:\(appKey)" }
        save()
    }

    func removeApp(_ appKey: String, fromFolder folderID: String) {
        guard let idx = folders.firstIndex(where: { $0.id == folderID }) else { return }
        folders[idx].appKeys.removeAll { $0 == appKey }
        if !order.contains("app:\(appKey)") {
            if let fPos = order.firstIndex(of: "folder:\(folderID)") {
                order.insert("app:\(appKey)", at: min(fPos + 1, order.count))
            } else {
                order.append("app:\(appKey)")
            }
        }
        save()
    }

    func moveInFolder(_ folderID: String, draggedKey: String, before targetKey: String) {
        guard draggedKey != targetKey,
              let idx = folders.firstIndex(where: { $0.id == folderID }),
              let from = folders[idx].appKeys.firstIndex(of: draggedKey),
              let to = folders[idx].appKeys.firstIndex(of: targetKey)
        else { return }
        let moved = folders[idx].appKeys.remove(at: from)
        folders[idx].appKeys.insert(moved, at: to)
        save()
    }

    func toggleHidden(_ appKey: String) {
        if hidden.contains(appKey) {
            hidden.remove(appKey)
        } else {
            hidden.insert(appKey)
            removeAppFromAllFolders(appKey)
        }
        save()
    }

    func resetLayout() {
        order = []
        folders = []
        hidden = []
        showHidden = false
        save()
    }

    private func removeAppFromAllFolders(_ appKey: String) {
        for idx in folders.indices {
            folders[idx].appKeys.removeAll { $0 == appKey }
        }
    }

    private func load() {
        guard let data = UserDefaults.standard.data(forKey: Self.storageKey),
              let snap = try? JSONDecoder().decode(Snapshot.self, from: data)
        else { return }
        order = snap.order
        folders = snap.folders
        hidden = Set(snap.hidden)
    }

    private func save() {
        let snap = Snapshot(order: order, folders: folders, hidden: Array(hidden).sorted())
        if let data = try? JSONEncoder().encode(snap) {
            UserDefaults.standard.set(data, forKey: Self.storageKey)
        }
    }
}

// MARK: - Apps Grid

/// Every app on every paired machine, as a drag-and-drop home screen with real icons and folders.
struct AppsView: View {
    let model: FleetModel
    let newChat: () -> Void

    @State private var layout = AppsLayoutStore()
    @State private var path = NavigationPath()
    @State private var query = ""
    @State private var pairing = false
    @State private var openFolderID: String?
    @State private var newFolderName = ""
    @State private var newFolderInitialApp: String?
    @State private var creatingFolder = false
    @State private var renamingFolder: AppFolder?
    @State private var renameText = ""
    @State private var targetedDropID: String?

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.nodes.isEmpty {
                    unpaired
                } else {
                    grid
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(ADI.bg)
            .navigationTitle("Apps")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button("New folder…") {
                            newFolderInitialApp = nil
                            newFolderName = ""
                            creatingFolder = true
                        }
                        if model.nodes.count > 1 {
                            Divider()
                            Picker("Machine", selection: Binding(
                                get: { layout.selectedNode ?? "" },
                                set: { layout.selectedNode = $0.isEmpty ? nil : $0 }
                            )) {
                                Text("All machines").tag("")
                                ForEach(model.nodes) { node in
                                    Text(node.petname).tag(node.petname)
                                }
                            }
                        }
                        if !layout.hidden.isEmpty {
                            Divider()
                            Toggle("Show hidden (\(layout.hidden.count))", isOn: $layout.showHidden)
                        }
                        if layout.isCustomized {
                            Divider()
                            Button("Reset layout", role: .destructive) {
                                withAnimation(.spring(duration: 0.25)) {
                                    layout.resetLayout()
                                }
                            }
                        }
                    } label: {
                        LucideIcon(icon: .ellipsis, label: "More")
                    }
                    .disabled(model.nodes.isEmpty)
                }
            }
            .appDestination(model)
            .sheet(isPresented: $pairing) { PairView(model: model) }
            .sheet(isPresented: Binding(
                get: { openFolderID != nil },
                set: { if !$0 { openFolderID = nil } }
            )) {
                if let folderID = openFolderID {
                    AppFolderSheet(
                        folderID: folderID,
                        layout: layout,
                        tilesByKey: tilesByKey,
                        allTiles: tiles,
                        showsNode: model.nodes.count > 1
                    ) { route in
                        openFolderID = nil
                        path.append(route)
                    }
                }
            }
            .alert("New folder", isPresented: $creatingFolder) {
                TextField("Folder name", text: $newFolderName)
                Button("Create") {
                    withAnimation(.spring(duration: 0.25)) {
                        _ = layout.createFolder(name: newFolderName, initialAppKey: newFolderInitialApp)
                    }
                    newFolderInitialApp = nil
                }
                Button("Cancel", role: .cancel) { newFolderInitialApp = nil }
            }
            .alert("Rename folder", isPresented: Binding(
                get: { renamingFolder != nil },
                set: { if !$0 { renamingFolder = nil } }
            )) {
                TextField("Folder name", text: $renameText)
                Button("Rename") {
                    if let f = renamingFolder {
                        layout.renameFolder(f.id, to: renameText)
                    }
                    renamingFolder = nil
                }
                Button("Cancel", role: .cancel) { renamingFolder = nil }
            }
        }
    }

    struct Tile: Identifiable {
        let node: Node
        let app: NodeDashboard
        var id: String { "\(node.petname)/\(app.id)" }
    }

    private enum GridEntry: Identifiable {
        case app(Tile)
        case folder(AppFolder, [Tile])

        var id: String {
            switch self {
            case let .app(tile): "app:\(tile.id)"
            case let .folder(folder, _): "folder:\(folder.id)"
            }
        }
    }

    private var tiles: [Tile] {
        model.nodes.flatMap { node in
            (model.dashboards[node.petname] ?? []).map { Tile(node: node, app: $0) }
        }
    }

    private var tilesByKey: [String: Tile] {
        Dictionary(uniqueKeysWithValues: tiles.map { ($0.id, $0) })
    }

    private var visibleEntries: [GridEntry] {
        let needle = query.trimmingCharacters(in: .whitespaces)
        if !needle.isEmpty {
            // While searching, flatten folders so every matching app is directly launchable.
            return tiles
                .filter { tile in
                    if let selected = layout.selectedNode, tile.node.petname != selected { return false }
                    if !layout.showHidden, layout.hidden.contains(tile.id) { return false }
                    return tile.app.name.localizedCaseInsensitiveContains(needle)
                        || (tile.app.description ?? "").localizedCaseInsensitiveContains(needle)
                        || tile.node.petname.localizedCaseInsensitiveContains(needle)
                }
                .map { .app($0) }
        }

        let byKey = tilesByKey
        var folderedKeys: Set<String> = []
        var entryMap: [String: GridEntry] = [:]

        for folder in layout.folders {
            let members = folder.appKeys.compactMap { key -> Tile? in
                guard let tile = byKey[key] else { return nil }
                if let selected = layout.selectedNode, tile.node.petname != selected { return nil }
                if !layout.showHidden, layout.hidden.contains(tile.id) { return nil }
                return tile
            }
            for tile in members { folderedKeys.insert(tile.id) }
            // Keep folder visible if it has matching members or has no machine filter active.
            if !members.isEmpty || layout.selectedNode == nil {
                entryMap["folder:\(folder.id)"] = .folder(folder, members)
            }
        }

        for tile in tiles {
            if let selected = layout.selectedNode, tile.node.petname != selected { continue }
            if !layout.showHidden, layout.hidden.contains(tile.id) { continue }
            if folderedKeys.contains(tile.id) { continue }
            entryMap["app:\(tile.id)"] = .app(tile)
        }

        var ordered: [GridEntry] = []
        var used: Set<String> = []
        for id in layout.order {
            if let entry = entryMap[id], used.insert(id).inserted {
                ordered.append(entry)
            }
        }
        // Append any new folders/apps not yet in `order`.
        for folder in layout.folders {
            let id = "folder:\(folder.id)"
            if let entry = entryMap[id], used.insert(id).inserted {
                ordered.append(entry)
            }
        }
        for tile in tiles {
            let id = "app:\(tile.id)"
            if let entry = entryMap[id], used.insert(id).inserted {
                ordered.append(entry)
            }
        }
        return ordered
    }

    private var unpaired: some View {
        VStack(spacing: 12) {
            LucideIcon(icon: .layoutGrid, size: .xl)
                .foregroundStyle(ADI.ink3)
            Text("No nodes yet")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text("Pair a machine and its apps show up here — reached by key over the mesh, with no port open on either side.")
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
    }

    private var grid: some View {
        let entries = visibleEntries
        let currentIDs = entries.map(\.id)
        let isSearching = !query.trimmingCharacters(in: .whitespaces).isEmpty

        return ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    Text(layout.selectedNode ?? "All apps")
                        .font(ADI.sans(14, .semibold))
                        .foregroundStyle(ADI.ink)
                    Text("\(tiles.count)")
                        .font(ADI.TextStyle.label.monospacedDigit())
                        .foregroundStyle(ADI.ink2)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(ADI.chip, in: RoundedRectangle(cornerRadius: ADI.Radius.sm))
                    Spacer()
                    if layout.selectedNode != nil {
                        Button("All machines") { layout.selectedNode = nil }
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink2)
                            .buttonStyle(.plain)
                    }
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 96), spacing: 8, alignment: .top)], spacing: 10) {
                    ForEach(entries) { entry in
                        switch entry {
                        case let .app(tile):
                            appGridCell(tile: tile, entryID: entry.id, currentIDs: currentIDs, canDrag: !isSearching)
                        case let .folder(folder, members):
                            folderGridCell(folder: folder, members: members, entryID: entry.id, currentIDs: currentIDs, canDrag: !isSearching)
                        }
                    }
                }
                if let status {
                    Text(status)
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink3)
                }
            }
            .padding(16)
        }
        .searchable(text: $query, prompt: "Search apps")
        .refreshable { await model.refresh() }
    }

    @ViewBuilder
    private func appGridCell(tile: Tile, entryID: String, currentIDs: [String], canDrag: Bool) -> some View {
        let isHidden = layout.hidden.contains(tile.id)
        let isTarget = targetedDropID == entryID
        let core = Group {
            if let service = tile.app.service {
                Button {
                    path.append(AppRoute(node: tile.node.petname, service: service))
                } label: {
                    AppTile(
                        tile.app,
                        on: tile.node,
                        showsNode: model.nodes.count > 1 && layout.selectedNode == nil,
                        isHidden: isHidden,
                        isDropTarget: isTarget
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("app")
            } else {
                AppTile(
                    tile.app,
                    on: tile.node,
                    showsNode: model.nodes.count > 1 && layout.selectedNode == nil,
                    isHidden: isHidden,
                    isDropTarget: isTarget
                )
                .opacity(0.5)
            }
        }
        .contextMenu {
            if let service = tile.app.service {
                Button("Open") {
                    path.append(AppRoute(node: tile.node.petname, service: service))
                }
            }
            Menu("Move to folder") {
                ForEach(layout.folders) { folder in
                    Button(folder.name) {
                        withAnimation(.spring(duration: 0.25)) {
                            layout.addApp(tile.id, toFolder: folder.id)
                        }
                    }
                }
                if !layout.folders.isEmpty { Divider() }
                Button("New folder…") {
                    newFolderInitialApp = tile.id
                    newFolderName = ""
                    creatingFolder = true
                }
            }
            Button("Move to front") {
                withAnimation(.spring(duration: 0.25)) {
                    layout.moveToFront(entryID, currentIDs: currentIDs)
                }
            }
            Button(isHidden ? "Unhide app" : "Hide app") {
                withAnimation(.spring(duration: 0.25)) {
                    layout.toggleHidden(tile.id)
                }
            }
            Button("Copy ADI link") {
                Platform.copy("[[adi:app:\(tile.app.id)|\(tile.app.name)]]")
            }
        }

        if canDrag {
            core
                .draggable(entryID)
                .dropDestination(for: String.self) { items, _ in
                    guard let draggedID = items.first, draggedID != entryID else { return false }
                    withAnimation(.spring(duration: 0.25)) {
                        layout.move(draggedID: draggedID, before: entryID, currentIDs: currentIDs)
                    }
                    return true
                } isTargeted: { targeting in
                    targetedDropID = targeting ? entryID : (targetedDropID == entryID ? nil : targetedDropID)
                }
        } else {
            core
        }
    }

    @ViewBuilder
    private func folderGridCell(
        folder: AppFolder,
        members: [Tile],
        entryID: String,
        currentIDs: [String],
        canDrag: Bool
    ) -> some View {
        let isTarget = targetedDropID == entryID
        let core = Button {
            openFolderID = folder.id
        } label: {
            AppFolderTile(folder: folder, members: members, isDropTarget: isTarget)
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button("Open") { openFolderID = folder.id }
            Button("Rename…") {
                renameText = folder.name
                renamingFolder = folder
            }
            Button("Move to front") {
                withAnimation(.spring(duration: 0.25)) {
                    layout.moveToFront(entryID, currentIDs: currentIDs)
                }
            }
            Button("Delete folder", role: .destructive) {
                withAnimation(.spring(duration: 0.25)) {
                    layout.deleteFolder(folder.id)
                }
            }
        }

        if canDrag {
            core
                .draggable(entryID)
                .dropDestination(for: String.self) { items, _ in
                    guard let draggedID = items.first, draggedID != entryID else { return false }
                    withAnimation(.spring(duration: 0.25)) {
                        if draggedID.hasPrefix("app:") {
                            let appKey = String(draggedID.dropFirst("app:".count))
                            layout.addApp(appKey, toFolder: folder.id)
                        } else {
                            layout.move(draggedID: draggedID, before: entryID, currentIDs: currentIDs)
                        }
                    }
                    return true
                } isTargeted: { targeting in
                    targetedDropID = targeting ? entryID : (targetedDropID == entryID ? nil : targetedDropID)
                }
        } else {
            core
        }
    }

    /// The one line under the grid, for when the grid alone does not explain itself.
    private var status: String? {
        let needle = query.trimmingCharacters(in: .whitespaces)
        if tiles.isEmpty, !model.listing.isEmpty { return "Loading apps…" }
        if !needle.isEmpty, visibleEntries.isEmpty { return "No apps found for “\(needle)”." }
        if tiles.isEmpty {
            return model.listingFailure.isEmpty
                ? "No apps on your machines yet."
                : "Some apps could not be loaded. The event log on the Fleet tab says why."
        }
        return nil
    }
}

/// One app tile: real SVG/raster icon (with Lucide/initials fallback), name, and machine.
private struct AppTile: View {
    let app: NodeDashboard
    let node: Node
    let showsNode: Bool
    var isHidden: Bool = false
    var isDropTarget: Bool = false

    init(
        _ app: NodeDashboard,
        on node: Node,
        showsNode: Bool,
        isHidden: Bool = false,
        isDropTarget: Bool = false
    ) {
        self.app = app
        self.node = node
        self.showsNode = showsNode
        self.isHidden = isHidden
        self.isDropTarget = isDropTarget
    }

    var body: some View {
        VStack(spacing: 8) {
            AppIconGraphicView(node: node.petname, app: app, compact: false)
                .scaleEffect(isDropTarget ? 1.06 : 1)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(isDropTarget ? ADI.accent : Color.clear, lineWidth: 2)
                )
            VStack(spacing: 2) {
                Text(app.name)
                    .font(ADI.sans(13, .medium))
                    .foregroundStyle(ADI.ink)
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                if showsNode {
                    Text(node.petname)
                        .lineLimit(1)
                }
                if let notice {
                    Text(notice)
                        .multilineTextAlignment(.center)
                }
            }
            .font(ADI.sans(11))
            .foregroundStyle(ADI.ink3)
        }
        .opacity(isHidden ? 0.45 : 1)
        .padding(.horizontal, 4)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var notice: String? {
        if isHidden { return "Hidden" }
        if app.service == nil { return "No app address" }
        if !app.allowed, !node.any_service { return "Asks for access" }
        return nil
    }
}

/// A folder tile holding up to 4 mini app icon previews (mirrors desktop `FolderTile.tsx`).
private struct AppFolderTile: View {
    let folder: AppFolder
    let members: [AppsView.Tile]
    var isDropTarget: Bool = false

    var body: some View {
        VStack(spacing: 8) {
            ZStack {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(ADI.bgRaise)
                if members.isEmpty {
                    LucideIcon(icon: .folder, size: .xl)
                        .foregroundStyle(ADI.ink3)
                } else {
                    let preview = Array(members.prefix(4))
                    LazyVGrid(columns: [GridItem(.fixed(20), spacing: 4), GridItem(.fixed(20), spacing: 4)], spacing: 4) {
                        ForEach(preview) { tile in
                            AppIconGraphicView(node: tile.node.petname, app: tile.app, compact: true)
                        }
                    }
                    .padding(6)
                }
            }
            .frame(width: 56, height: 56)
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(isDropTarget ? ADI.accent : ADI.lineStrong, lineWidth: isDropTarget ? 2 : 1)
            )
            .scaleEffect(isDropTarget ? 1.08 : 1)

            VStack(spacing: 2) {
                Text(folder.name)
                    .font(ADI.sans(13, .medium))
                    .foregroundStyle(ADI.ink)
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                Text(members.count == 1 ? "1 app" : "\(members.count) apps")
                    .font(ADI.sans(11))
                    .foregroundStyle(ADI.ink3)
            }
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
    }
}

/// Sheet opened when tapping an app folder: launch apps, drag to reorder inside, add/remove apps, rename, delete.
private struct AppFolderSheet: View {
    let folderID: String
    let layout: AppsLayoutStore
    let tilesByKey: [String: AppsView.Tile]
    let allTiles: [AppsView.Tile]
    let showsNode: Bool
    let onOpenApp: (AppRoute) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var adding = false
    @State private var renaming = false
    @State private var renameText = ""
    @State private var targetedKey: String?

    private var folder: AppFolder? { layout.folder(id: folderID) }
    private var members: [AppsView.Tile] {
        (folder?.appKeys ?? []).compactMap { tilesByKey[$0] }
    }
    private var availableToAdd: [AppsView.Tile] {
        let inThis = Set(folder?.appKeys ?? [])
        return allTiles.filter { !inThis.contains($0.id) && !layout.hidden.contains($0.id) }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if members.isEmpty {
                        VStack(spacing: 10) {
                            LucideIcon(icon: .folder, size: .xl).foregroundStyle(ADI.ink3)
                            Text("Empty folder")
                                .font(ADI.TextStyle.section)
                                .foregroundStyle(ADI.ink)
                            Text("Drag apps onto this folder on the Apps screen, or add them below.")
                                .font(ADI.TextStyle.small)
                                .foregroundStyle(ADI.ink2)
                                .multilineTextAlignment(.center)
                            Button("Add apps") { adding = true }
                                .buttonStyle(.adi(.accent, .small))
                                .padding(.top, 4)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                    } else {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 96), spacing: 8, alignment: .top)], spacing: 10) {
                            ForEach(members) { tile in
                                Button {
                                    if let service = tile.app.service {
                                        onOpenApp(AppRoute(node: tile.node.petname, service: service))
                                    }
                                } label: {
                                    AppTile(
                                        tile.app,
                                        on: tile.node,
                                        showsNode: showsNode,
                                        isDropTarget: targetedKey == tile.id
                                    )
                                }
                                .buttonStyle(.plain)
                                .draggable(tile.id)
                                .dropDestination(for: String.self) { items, _ in
                                    guard let dragged = items.first, dragged != tile.id else { return false }
                                    withAnimation(.spring(duration: 0.25)) {
                                        layout.moveInFolder(folderID, draggedKey: dragged, before: tile.id)
                                    }
                                    return true
                                } isTargeted: { on in
                                    targetedKey = on ? tile.id : (targetedKey == tile.id ? nil : targetedKey)
                                }
                                .contextMenu {
                                    if let service = tile.app.service {
                                        Button("Open") {
                                            onOpenApp(AppRoute(node: tile.node.petname, service: service))
                                        }
                                    }
                                    Button("Remove from folder") {
                                        withAnimation(.spring(duration: 0.25)) {
                                            layout.removeApp(tile.id, fromFolder: folderID)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(ADI.bg)
            .navigationTitle(folder?.name ?? "Folder")
            .adiInlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button("Add apps…") { adding = true }
                        Button("Rename…") {
                            renameText = folder?.name ?? ""
                            renaming = true
                        }
                        Divider()
                        Button("Delete folder", role: .destructive) {
                            layout.deleteFolder(folderID)
                            dismiss()
                        }
                    } label: {
                        LucideIcon(icon: .ellipsis, label: "Folder options")
                    }
                }
            }
            .alert("Rename folder", isPresented: $renaming) {
                TextField("Folder name", text: $renameText)
                Button("Rename") { layout.renameFolder(folderID, to: renameText) }
                Button("Cancel", role: .cancel) {}
            }
            .sheet(isPresented: $adding) {
                NavigationStack {
                    List {
                        ForEach(availableToAdd) { tile in
                            Button {
                                layout.addApp(tile.id, toFolder: folderID)
                            } label: {
                                HStack(spacing: 12) {
                                    AppIconGraphicView(node: tile.node.petname, app: tile.app, compact: false)
                                        .scaleEffect(0.62)
                                        .frame(width: 36, height: 36)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(tile.app.name)
                                            .font(ADI.sans(15, .medium))
                                            .foregroundStyle(ADI.ink)
                                        if showsNode {
                                            Text(tile.node.petname)
                                                .font(ADI.TextStyle.label)
                                                .foregroundStyle(ADI.ink3)
                                        }
                                    }
                                    Spacer()
                                    LucideIcon(icon: .plus, size: .sm)
                                        .foregroundStyle(ADI.ink3)
                                }
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .adiRow()
                        }
                    }
                    .listStyle(.plain)
                    .scrollContentBackground(.hidden)
                    .background(ADI.bg)
                    .navigationTitle("Add to \(folder?.name ?? "Folder")")
                    .adiInlineTitle()
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { adding = false }
                        }
                    }
                }
                #if os(macOS)
                .frame(minWidth: 400, minHeight: 440)
                #endif
            }
        }
        #if os(macOS)
        .frame(minWidth: 460, minHeight: 460)
        #endif
    }
}

/// Where an `AppRoute` goes: the service, full-screen, on the node it names — asking that node to
/// share it first when this phone holds no grant for it.
struct AppPage: View {
    let route: AppRoute
    let model: FleetModel

    var body: some View {
        if let node = model.nodes.first(where: { $0.petname == route.node }) {
            ServiceView(
                node: node, service: route.service,
                share: !model.granted(route.service, on: node),
                path: route.path, model: model)
        }
    }
}

extension View {
    func appDestination(_ model: FleetModel) -> some View {
        navigationDestination(for: AppRoute.self) { AppPage(route: $0, model: model) }
    }
}
