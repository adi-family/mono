import SwiftUI

/// Browse directories inside a paired machine's ADI store (`/api/fs/list`).
struct FilesBrowserView: View {
    let route: FileRoute
    let navigate: (AdiDestination) -> Void

    @State private var listing: FsListingDTO?
    @State private var loading = true
    @State private var query = ""
    @State private var failure: String?

    var body: some View {
        Group {
            if loading, listing == nil {
                ProgressView().controlSize(.large)
            } else if let failure, listing == nil {
                Note(icon: .triangleAlert, text: failure).padding(20)
            } else {
                List {
                    if let parent = listing?.parent {
                        Button {
                            navigate(.file(FileRoute(node: route.node, path: parent, isDirectory: true)))
                        } label: {
                            HStack(spacing: 10) {
                                LucideIcon(icon: .folderOpen)
                                    .foregroundStyle(ADI.ink3)
                                Text("..")
                                    .font(ADI.TextStyle.mono)
                                    .foregroundStyle(ADI.ink2)
                            }
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .adiRow()
                    }

                    ForEach(shown) { entry in
                        let nextPath = route.path.isEmpty ? entry.name : "\(route.path)/\(entry.name)"
                        Button {
                            navigate(.file(FileRoute(
                                node: route.node, path: nextPath, isDirectory: entry.isDir)))
                        } label: {
                            HStack(spacing: 10) {
                                LucideIcon(icon: entry.isDir ? .folder : .fileText)
                                    .foregroundStyle(entry.isDir ? ADI.ink2 : ADI.ink3)
                                Text(entry.name)
                                    .font(ADI.sans(14.5, entry.isDir ? .medium : .regular))
                                    .foregroundStyle(ADI.ink)
                                    .lineLimit(1)
                                Spacer(minLength: 8)
                                if !entry.isDir {
                                    Text(ByteCountFormatter.string(fromByteCount: Int64(entry.size), countStyle: .file))
                                        .font(ADI.TextStyle.label.monospacedDigit())
                                        .foregroundStyle(ADI.ink3)
                                }
                                LucideIcon(icon: .chevronRight, size: .sm)
                                    .foregroundStyle(ADI.ink3)
                            }
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .adiRow()
                        .contextMenu {
                            Button("Copy ADI link") {
                                Platform.copy("[[adi:file:\(nextPath)]]")
                            }
                        }
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .searchable(text: $query, prompt: "Filter directory")
                .refreshable { await load() }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ADI.bg)
        .adiHideTabBar()
        .navigationTitle(route.path.isEmpty ? "\(route.node) files" : (route.path as NSString).lastPathComponent)
        .adiInlineTitle()
        .task(id: route) { await load() }
    }

    private var shown: [FileEntryDTO] {
        let entries = listing?.entries ?? []
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return entries }
        return entries.filter { $0.name.localizedCaseInsensitiveContains(needle) }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            listing = try await NodeAPI(node: route.node).listDirectory(path: route.path)
            failure = nil
        } catch {
            failure = error.localizedDescription
        }
    }
}

/// View a text or markdown file from a paired machine's ADI store (`/api/fs/read`).
struct FileDetailView: View {
    let route: FileRoute
    let model: FleetModel
    let chats: ChatStore
    let navigate: (AdiDestination) -> Void

    @State private var file: FsContentDTO?
    @State private var loading = true
    @State private var failure: String?
    @State private var rawSource = false
    @State private var copied = false

    private var isMarkdown: Bool {
        let lower = route.path.lowercased()
        return lower.hasSuffix(".md") || lower.hasSuffix(".markdown")
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(route.path)
                    .font(ADI.mono(12))
                    .foregroundStyle(ADI.ink3)
                    .textSelection(.enabled)
                Hairline()

                if let file {
                    if isMarkdown, !rawSource {
                        MarkdownView(text: file.content).equatable()
                    } else {
                        codeLines(file.content)
                    }
                } else if loading {
                    ProgressView().controlSize(.large).frame(maxWidth: .infinity).padding(.top, 40)
                } else if let failure {
                    Note(icon: .triangleAlert, text: failure)
                }
            }
            .padding(16)
            .frame(maxWidth: 820, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(ADI.bg)
        .adiHideTabBar()
        .navigationTitle((route.path as NSString).lastPathComponent)
        .adiInlineTitle()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                HStack(spacing: 10) {
                    if isMarkdown {
                        Button {
                            rawSource.toggle()
                        } label: {
                            LucideIcon(icon: .code, label: rawSource ? "Rendered view" : "Raw source")
                                .foregroundStyle(rawSource ? ADI.ink : ADI.ink3)
                        }
                    }
                    Menu {
                        if let file {
                            Button(copied ? "Copied" : "Copy content") {
                                Platform.copy(file.content)
                                copied = true
                            }
                        }
                        Button("Copy ADI link") {
                            let suffix = route.line.map { ":\($0)" } ?? ""
                            Platform.copy("[[adi:file:\(route.path)\(suffix)]]")
                        }
                        Button("Open in control panel") {
                            let encoded = route.path.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? route.path
                            navigate(.app(AppRoute(node: route.node, service: "app", path: "/files?path=\(encoded)")))
                        }
                    } label: {
                        LucideIcon(icon: .ellipsis, label: "More")
                    }
                }
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            let paired = model.nodes.map(\.petname)
            guard let target = AdiRef.resolveURL(
                url,
                defaultNode: route.node,
                paired: paired,
                chatLookup: { node, runID in chats.findChat(node: node, runID: runID) }
            ) else { return .systemAction }
            navigate(target)
            return .handled
        })
        .task(id: route) { await load() }
    }

    private func codeLines(_ content: String) -> some View {
        let lines = content.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        return ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(lines.enumerated()), id: \.offset) { idx, line in
                    let lineNo = idx + 1
                    let highlighted = route.line == lineNo
                    HStack(alignment: .top, spacing: 12) {
                        Text("\(lineNo)")
                            .font(ADI.mono(11.5))
                            .foregroundStyle(highlighted ? ADI.ink : ADI.ink3)
                            .frame(minWidth: 34, alignment: .trailing)
                        Text(line.isEmpty ? " " : line)
                            .font(ADI.mono(12.5))
                            .foregroundStyle(ADI.code)
                            .textSelection(.enabled)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(highlighted ? ADI.bgActive : Color.clear, in: RoundedRectangle(cornerRadius: 4))
                }
            }
        }
        .padding(10)
        .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(ADI.line, lineWidth: 1))
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            file = try await NodeAPI(node: route.node).readFile(path: route.path)
            failure = nil
        } catch {
            // If the path turned out to be a directory, show the directory browser instead.
            if (try? await NodeAPI(node: route.node).listDirectory(path: route.path)) != nil {
                navigate(.file(FileRoute(node: route.node, path: route.path, isDirectory: true)))
                return
            }
            failure = error.localizedDescription
        }
    }
}

// MARK: - Unified native navigation destinations

extension View {
    func adiDestinations(
        model: FleetModel,
        chats: ChatStore,
        tasks: TaskStore,
        knowledge: KnowledgeStore,
        navigate: @escaping (AdiDestination) -> Void
    ) -> some View {
        self
            .navigationDestination(for: AdiDestination.self) { dest in
                switch dest {
                case let .chat(route):
                    ChatView(route: route, model: model, store: chats, navigate: navigate)
                case let .task(route):
                    TaskDetailView(route: route, model: model, chats: chats, store: tasks, navigate: navigate)
                case let .knowledge(route):
                    if route.noteID != nil {
                        KnowledgeNoteView(route: route, model: model, chats: chats, navigate: navigate)
                    } else {
                        KnowledgeBaseView(route: route, model: model, chats: chats, navigate: navigate)
                    }
                case let .file(route):
                    if route.isDirectory {
                        FilesBrowserView(route: route, navigate: navigate)
                    } else {
                        FileDetailView(route: route, model: model, chats: chats, navigate: navigate)
                    }
                case let .app(route):
                    AppPage(route: route, model: model)
                }
            }
            .navigationDestination(for: ChatRoute.self) { route in
                ChatView(route: route, model: model, store: chats, navigate: navigate)
            }
            .appDestination(model)
    }
}
