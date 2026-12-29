import PhotosUI
import SwiftUI

/// One conversation with an agent, styled as a native Telegram-like messenger thread.
struct ChatView: View {
    let route: ChatRoute
    let model: FleetModel
    let store: ChatStore
    /// Navigate natively to another chat, task, knowledge note, file, or app.
    let navigate: (AdiDestination) -> Void

    @State private var thread: ChatThread
    @State private var draft = ""
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var pendingUploads: [PendingAttachment] = []
    @State private var uploadError: String?
    @State private var previewImage: PreviewedImage?
    @State private var editingAttachment: EditingAttachment?
    @FocusState private var typing: Bool

    struct PendingAttachment: Identifiable {
        let id = UUID()
        let original: ChatPlatformImage
        var preview: ChatPlatformImage
        var editState = ImageEditState()
        var uploaded: ChatAttachment?
        var uploading: Bool
        var uploadGeneration: Int = 0
    }

    struct EditingAttachment: Identifiable {
        let id: UUID
        let original: ChatPlatformImage
        let initialState: ImageEditState
    }

    struct PreviewedImage: Identifiable {
        let id = UUID()
        let image: ChatPlatformImage
        let title: String
    }

    init(route: ChatRoute, model: FleetModel, store: ChatStore, navigate: @escaping (AdiDestination) -> Void) {
        self.route = route
        self.model = model
        self.store = store
        self.navigate = navigate
        _thread = State(initialValue: ChatThread(node: route.node, agent: route.agent, runID: route.runID))
    }

    private var agentInfo: ChatAgent? {
        store.agent(node: route.node, name: route.agent)
    }

    var body: some View {
        ScrollViewReader { proxy in
            Group {
                if thread.loaded, thread.turns.isEmpty, thread.runID == nil {
                    // Empty new chat: centered cleanly on the canvas instead of smashed to the bottom.
                    opening
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .contentShape(Rectangle())
                        .onTapGesture { typing = false }
                } else {
                    ScrollView {
                        // Not lazy, on purpose. A lazy stack estimates the heights of rows it has not built,
                        // and with the scroll anchored to the bottom every correction to an estimate moves
                        // the content and asks for another: scrolling up through a long answer spun the main
                        // thread without ever settling. A read holds one page of turns, which is cheap to
                        // lay out whole.
                        VStack(alignment: .leading, spacing: 10) {
                            if !thread.loaded {
                                ProgressView()
                                    .controlSize(.regular)
                                    .frame(maxWidth: .infinity)
                                    .padding(.top, 48)
                            }
                            if thread.hasEarlier {
                                Button("Earlier messages") { Task { await thread.loadEarlier() } }
                                    .buttonStyle(.adi(.quiet, .small))
                                    .frame(maxWidth: .infinity)
                            }
                            ForEach(Array(thread.turns.enumerated()), id: \.element.id) { index, turn in
                                if let dayLabel = Self.dayHeader(for: turn, previous: index > 0 ? thread.turns[index - 1] : nil) {
                                    Text(dayLabel)
                                        .font(ADI.sans(11.5, .medium))
                                        .foregroundStyle(ADI.ink2)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 4)
                                        .background(ADI.bgRaise.opacity(0.9), in: Capsule())
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 6)
                                }
                                TurnView(
                                    node: route.node,
                                    turn: turn,
                                    thread: thread,
                                    onSendSnippet: { text in
                                        Task {
                                            if await thread.send(text) {
                                                withAnimation(nil) { proxy.scrollTo(Self.end, anchor: .bottom) }
                                            }
                                        }
                                    },
                                    onPreviewImage: { img, title in
                                        previewImage = PreviewedImage(image: img, title: title)
                                    }
                                )
                            }
                            if let ask = thread.ask {
                                AskCard(ask: ask) { replies in await thread.answer(ask, replies: replies) }
                                    // A new question is a new form: answers ticked for the last one must
                                    // not carry over to it.
                                    .id(ask.id)
                            }
                            Color.clear.frame(height: 6).id(Self.end)
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 14)
                        .frame(maxWidth: 720)
                        .frame(maxWidth: .infinity)
                    }
                    // Opens at the latest message and stays there while an answer grows — unless the
                    // reader has scrolled up, which the anchor leaves alone.
                    .defaultScrollAnchor(.bottom)
                    .scrollDismissesKeyboard(.interactively)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                composer { withAnimation(nil) { proxy.scrollTo(Self.end, anchor: .bottom) } }
            }
        }
        .background(ADI.bg)
        // The bottom edge belongs to the composer here; the tabs come back with the list.
        .adiHideTabBar()
        .navigationTitle(route.title)
        .adiInlineTitle()
        .toolbar {
            ToolbarItem(placement: .principal) {
                HStack(spacing: 8) {
                    AgentAvatarBadge(
                        node: route.node,
                        avatar: agentInfo?.avatar,
                        avatarUrl: agentInfo?.avatarUrl,
                        size: 26
                    )
                    VStack(alignment: .leading, spacing: 1) {
                        Text(route.title)
                            .font(ADI.sans(14.5, .semibold))
                            .foregroundStyle(ADI.ink)
                            .lineLimit(1)
                        HStack(spacing: 4) {
                            if thread.running {
                                StatusDot(color: Color(hex: 0x60A5FA))
                                Text("Running")
                            } else {
                                Text(route.node)
                            }
                        }
                        .font(ADI.sans(11))
                        .foregroundStyle(ADI.ink3)
                        .lineLimit(1)
                    }
                }
            }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    if let runID = thread.runID {
                        Button("Open in the control panel") {
                            navigate(.app(AppRoute(
                                node: route.node, service: "app", path: Self.panelPath(route.agent, runID))))
                        }
                        Button("Copy ADI link") {
                            Platform.copy("[[adi:chat:\(route.agent)/\(runID)|\(route.title)]]")
                        }
                    }
                    Button("Browse files on \(route.node)") {
                        navigate(.file(FileRoute(node: route.node, path: "", isDirectory: true)))
                    }
                    Button("Open \(route.node)’s control panel") {
                        navigate(.app(AppRoute(node: route.node, service: "app")))
                    }
                } label: {
                    LucideIcon(icon: .ellipsis, label: "More")
                }
            }
        }
        // Links to ADI entities (`[[adi:...]]`), panel routes (`/tasks/...`, `/files?path=...`,
        // `/knowledge?...`, `/chats/...`), and `<service>.adi` apps all stay native inside the app.
        .environment(\.openURL, OpenURLAction { url in
            let paired = model.nodes.map(\.petname)
            guard let target = AdiRef.resolveURL(
                url,
                defaultNode: route.node,
                paired: paired,
                chatLookup: { node, runID in store.findChat(node: node, runID: runID) }
            ) else { return .systemAction }
            navigate(target)
            return .handled
        })
        .task { await thread.follow() }
        .onChange(of: pickerItems) { _, items in
            guard !items.isEmpty else { return }
            let batch = items
            pickerItems = []
            Task { await handlePickedPhotos(batch) }
        }
        .sheet(item: $previewImage) { item in
            NavigationStack {
                ZStack {
                    Color.black.ignoresSafeArea()
                    #if os(iOS)
                    Image(uiImage: item.image)
                        .resizable()
                        .scaledToFit()
                    #else
                    Image(nsImage: item.image)
                        .resizable()
                        .scaledToFit()
                    #endif
                }
                .navigationTitle(item.title)
                .adiInlineTitle()
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Done") { previewImage = nil }
                    }
                }
            }
        }
        .modifier(ImageEditorPresenter(
            item: $editingAttachment,
            onSave: { id, newState, rendered, jpegData in
                editingAttachment = nil
                handleEditedAttachment(id: id, newState: newState, rendered: rendered, jpegData: jpegData)
            },
            onCancel: {
                editingAttachment = nil
            }
        ))
    }

    private static let end = "end"

    private static func dayHeader(for turn: Turn, previous: Turn?) -> String? {
        guard turn.at > 0 else { return nil }
        let date = Date(timeIntervalSince1970: Double(turn.at) / 1000)
        let cal = Calendar.current
        if let previous, previous.at > 0 {
            let prevDate = Date(timeIntervalSince1970: Double(previous.at) / 1000)
            if cal.isDate(date, inSameDayAs: prevDate) { return nil }
        }
        if cal.isDateInToday(date) { return "Today" }
        if cal.isDateInYesterday(date) { return "Yesterday" }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    private func handlePickedPhotos(_ items: [PhotosPickerItem]) async {
        uploadError = nil
        for item in items {
            guard let raw = try? await item.loadTransferable(type: Data.self),
                  let prepared = Self.prepareImageUpload(raw)
            else {
                uploadError = "Could not load selected image."
                continue
            }
            let entry = PendingAttachment(
                original: prepared.image,
                preview: prepared.image,
                uploaded: nil,
                uploading: true,
                uploadGeneration: 0
            )
            pendingUploads.append(entry)
            await uploadPendingAttachment(
                id: entry.id,
                data: prepared.data,
                generation: 0,
                filenamePrefix: "photo"
            )
        }
    }

    private func handleEditedAttachment(
        id: UUID,
        newState: ImageEditState,
        rendered: ChatPlatformImage,
        jpegData: Data
    ) {
        guard let idx = pendingUploads.firstIndex(where: { $0.id == id }) else { return }
        if pendingUploads[idx].editState == newState, pendingUploads[idx].uploaded != nil {
            return
        }
        uploadError = nil
        let nextGen = pendingUploads[idx].uploadGeneration + 1
        pendingUploads[idx].editState = newState
        pendingUploads[idx].preview = rendered
        pendingUploads[idx].uploaded = nil
        pendingUploads[idx].uploading = true
        pendingUploads[idx].uploadGeneration = nextGen
        Task {
            await uploadPendingAttachment(
                id: id,
                data: jpegData,
                generation: nextGen,
                filenamePrefix: "photo-edited"
            )
        }
    }

    private func uploadPendingAttachment(
        id: UUID,
        data: Data,
        generation: Int,
        filenamePrefix: String
    ) async {
        do {
            let uploaded = try await thread.uploadImage(
                data,
                filename: "\(filenamePrefix)-\(Int(Date().timeIntervalSince1970)).jpg",
                mediaType: "image/jpeg"
            )
            if let idx = pendingUploads.firstIndex(where: { $0.id == id }),
               pendingUploads[idx].uploadGeneration == generation
            {
                pendingUploads[idx].uploaded = uploaded
                pendingUploads[idx].uploading = false
            }
        } catch {
            if let idx = pendingUploads.firstIndex(where: { $0.id == id }),
               pendingUploads[idx].uploadGeneration == generation
            {
                pendingUploads[idx].uploading = false
            }
            uploadError = error.localizedDescription
        }
    }

    /// Resize down to max 2048px, normalize orientation to `.up`, and JPEG-encode so uploads stay fast.
    private static func prepareImageUpload(_ raw: Data) -> (data: Data, image: ChatPlatformImage)? {
        #if os(iOS)
        guard let rawImage = UIImage(data: raw) else { return nil }
        let original = rawImage.normalizedUpForEditor()
        let maxSide: CGFloat = 2048
        let size = original.editorPixelSize
        let scale = min(1, maxSide / max(size.width, size.height, 1))
        let target: UIImage
        if scale < 1 {
            let newSize = CGSize(width: max(1, floor(size.width * scale)), height: max(1, floor(size.height * scale)))
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.opaque = true
            let renderer = UIGraphicsImageRenderer(size: newSize, format: format)
            target = renderer.image { _ in original.draw(in: CGRect(origin: .zero, size: newSize)) }
        } else {
            target = original
        }
        guard let jpeg = target.jpegData(compressionQuality: 0.85) else { return nil }
        return (jpeg, target)
        #else
        guard let original = NSImage(data: raw),
              let tiff = original.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.85])
        else { return nil }
        return (jpeg, original)
        #endif
    }

    /// The conversation's own page on the panel's web UI.
    private static func panelPath(_ agent: String, _ run: String) -> String {
        let encoded = run.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? run
        return "/chats/\(encoded)"
    }

    /// A chat that has not started: centered native hero with the agent's real avatar.
    private var opening: some View {
        VStack(spacing: 12) {
            AgentAvatarBadge(
                node: route.node,
                avatar: agentInfo?.avatar,
                avatarUrl: agentInfo?.avatarUrl,
                size: 64
            )
            Text(route.agent)
                .font(ADI.sans(20, .semibold))
                .foregroundStyle(ADI.ink)
            HStack(spacing: 6) {
                if let project = agentInfo?.project, !project.isEmpty {
                    Text(project)
                    Text("·")
                }
                Text(route.node)
            }
            .font(ADI.TextStyle.small)
            .foregroundStyle(ADI.ink3)
        }
        .padding(.horizontal, 32)
    }

    /// Telegram-style native composer bar with photo upload picker, attachment strip, and circular send/stop button.
    private func composer(scroll: @escaping () -> Void) -> some View {
        let emptyText = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let uploadedIDs = pendingUploads.compactMap { $0.uploaded?.id }
        let anyUploading = pendingUploads.contains(where: \.uploading)
        let hasContent = !emptyText || !uploadedIDs.isEmpty
        let stops = !hasContent && thread.running
        return VStack(spacing: 0) {
            Hairline()
            VStack(spacing: 8) {
                if !thread.awaits.isEmpty {
                    ChatAwaitsPanel(
                        node: route.node,
                        awaits: thread.awaits,
                        onIgnore: { id in await thread.ignoreAwait(id) },
                        onApproveReport: { id in await thread.approveAdiReport(id) },
                        onDeclineReport: { id in await thread.declineAdiReport(id) },
                        onOpenTarget: { target in navigate(.chat(target)) },
                        onOpenPanel: {
                            let path = thread.runID.map { Self.panelPath(route.agent, $0) } ?? "/"
                            navigate(.app(AppRoute(node: route.node, service: "app", path: path)))
                        }
                    )
                }
                if let failure = uploadError ?? thread.writeFailure ?? thread.failure {
                    Note(icon: .triangleAlert, text: failure)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if !pendingUploads.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(pendingUploads) { item in
                                ZStack(alignment: .topTrailing) {
                                    Button {
                                        typing = false
                                        editingAttachment = EditingAttachment(
                                            id: item.id,
                                            original: item.original,
                                            initialState: item.editState
                                        )
                                    } label: {
                                        Group {
                                            #if os(iOS)
                                            Image(uiImage: item.preview)
                                                .resizable()
                                                .scaledToFill()
                                            #else
                                            Image(nsImage: item.preview)
                                                .resizable()
                                                .scaledToFill()
                                            #endif
                                        }
                                        .frame(width: 60, height: 60)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                .stroke(
                                                    item.uploaded == nil && !item.uploading ? ADI.err : ADI.line,
                                                    lineWidth: 1
                                                )
                                        )
                                        .overlay {
                                            if item.uploading {
                                                ZStack {
                                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                        .fill(Color.black.opacity(0.45))
                                                    ProgressView().controlSize(.small)
                                                }
                                            }
                                        }
                                        .overlay(alignment: .bottomTrailing) {
                                            if !item.uploading {
                                                LucideIcon(icon: .pencil, size: .sm)
                                                    .foregroundStyle(.white)
                                                    .scaleEffect(0.78)
                                                    .frame(width: 20, height: 20)
                                                    .background(Color.black.opacity(0.68), in: Circle())
                                                    .padding(3)
                                            }
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Edit image")
                                    Button {
                                        pendingUploads.removeAll { $0.id == item.id }
                                    } label: {
                                        LucideIcon(icon: .x, size: .sm, label: "Remove image")
                                            .foregroundStyle(.white)
                                            .frame(width: 20, height: 20)
                                            .background(Color.black.opacity(0.75), in: Circle())
                                    }
                                    .buttonStyle(.plain)
                                    .offset(x: 4, y: -4)
                                }
                                .padding(.top, 4)
                                .padding(.trailing, 4)
                            }
                        }
                        .padding(.horizontal, 4)
                    }
                }
                HStack(alignment: .bottom, spacing: 8) {
                    PhotosPicker(
                        selection: $pickerItems,
                        maxSelectionCount: max(1, 4 - pendingUploads.count),
                        matching: .images
                    ) {
                        LucideIcon(icon: .paperclip, size: .lg, label: "Attach image")
                            .foregroundStyle(ADI.ink2)
                            .frame(width: 34, height: 34)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(pendingUploads.count >= 4 || thread.sending)
                    .padding(.bottom, 3)

                    HStack(alignment: .bottom, spacing: 8) {
                        TextField("Message", text: $draft, axis: .vertical)
                            .lineLimit(1...6)
                            .font(ADI.TextStyle.body)
                            .foregroundStyle(ADI.ink)
                            .focused($typing)
                            .accessibilityIdentifier("composer")
                            .padding(.vertical, 7)
                            .padding(.leading, 8)
                        Button {
                            #if os(iOS)
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            #endif
                            if stops {
                                Task { await thread.stop() }
                            } else {
                                let text = draft
                                let attachments = uploadedIDs
                                let savedPending = pendingUploads
                                draft = ""
                                pendingUploads = []
                                uploadError = nil
                                Task {
                                    if await thread.send(text, attachments: attachments) {
                                        scroll()
                                    } else {
                                        draft = ChatThread.putBack(text, above: draft)
                                        pendingUploads = savedPending
                                    }
                                }
                            }
                        } label: {
                            LucideIcon(icon: stops ? .square : .arrowUp, size: .md, label: stops ? "Stop" : "Send")
                                .foregroundStyle(stops ? ADI.ink : (!hasContent ? ADI.ink3 : ADI.onAccent))
                                .frame(width: 32, height: 32)
                                .background(
                                    stops ? ADI.bgActive : (!hasContent ? ADI.chip : ADI.accent),
                                    in: Circle()
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled((!hasContent && !stops) || thread.sending || anyUploading)
                        .padding(.bottom, 2)
                    }
                    .padding(.leading, 6)
                    .padding(.trailing, 5)
                    .padding(.vertical, 4)
                    .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 22, style: .continuous)
                            .stroke(typing ? ADI.lineStrong : ADI.line, lineWidth: 1)
                    )
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 8)
            .padding(.bottom, 8)
            .frame(maxWidth: 744)
            .frame(maxWidth: .infinity)
        }
        .background(.bar)
    }
}

// MARK: - Turns (Telegram-style bubbles)

#if os(iOS)
typealias ChatPlatformImage = UIImage
#else
typealias ChatPlatformImage = NSImage
#endif

@MainActor
private final class AttachmentImageCache {
    static let shared = AttachmentImageCache()
    private var images: [String: ChatPlatformImage] = [:]

    func cached(node: String, path: String) -> ChatPlatformImage? {
        images["\(node)::\(path)"]
    }

    func load(node: String, path: String) async -> ChatPlatformImage? {
        let key = "\(node)::\(path)"
        if let hit = images[key] { return hit }
        guard let data = try? await NodeAPI(node: node).fetchData(path),
              let img = ChatPlatformImage(data: data)
        else { return nil }
        images[key] = img
        return img
    }
}

private struct AttachmentThumbView: View {
    let node: String
    let attachment: ChatAttachment
    let onTap: (ChatPlatformImage, String) -> Void
    @State private var image: ChatPlatformImage?

    var body: some View {
        Group {
            if let image {
                Button {
                    onTap(image, attachment.name)
                } label: {
                    Group {
                        #if os(iOS)
                        Image(uiImage: image)
                            .resizable()
                            .scaledToFill()
                        #else
                        Image(nsImage: image)
                            .resizable()
                            .scaledToFill()
                        #endif
                    }
                    .frame(maxWidth: 240, maxHeight: 220)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
            } else if attachment.isImage {
                ZStack {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(ADI.bgRaise)
                    ProgressView().controlSize(.small)
                }
                .frame(width: 160, height: 120)
            } else {
                HStack(spacing: 6) {
                    LucideIcon(icon: .paperclip, size: .sm)
                        .foregroundStyle(ADI.ink2)
                    Text(attachment.name)
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
        .task(id: "\(node)::\(attachment.id)") {
            guard attachment.isImage, !attachment.id.isEmpty else { return }
            if let hit = AttachmentImageCache.shared.cached(node: node, path: attachment.path) {
                image = hit
            } else {
                image = await AttachmentImageCache.shared.load(node: node, path: attachment.path)
            }
        }
    }
}

/// One message: Telegram-style outgoing (right) and incoming (left) bubbles with compact timestamps.
private struct TurnView: View {
    let node: String
    let turn: Turn
    let thread: ChatThread
    let onSendSnippet: (String) -> Void
    let onPreviewImage: (ChatPlatformImage, String) -> Void

    private var timeText: String? {
        guard turn.at > 0 else { return nil }
        let date = Date(timeIntervalSince1970: Double(turn.at) / 1000)
        return date.formatted(.dateTime.hour().minute())
    }

    var body: some View {
        if turn.isUser {
            VStack(alignment: .trailing, spacing: 4) {
                VStack(alignment: .trailing, spacing: 6) {
                    if !turn.images.isEmpty {
                        VStack(alignment: .trailing, spacing: 6) {
                            ForEach(turn.images) { att in
                                AttachmentThumbView(node: node, attachment: att, onTap: onPreviewImage)
                            }
                        }
                    }
                    if !turn.text.isEmpty {
                        Text(Markdown.inline(turn.text))
                            .font(ADI.TextStyle.body)
                            .foregroundStyle(ADI.ink)
                            .lineSpacing(3)
                            .multilineTextAlignment(.leading)
                            .textSelection(.enabled)
                    }
                    if let timeText {
                        Text(timeText)
                            .font(ADI.sans(10.5).monospacedDigit())
                            .foregroundStyle(ADI.ink3)
                    }
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 9)
                .background(ADI.bgActive, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .contextMenu {
                    if !turn.text.isEmpty {
                        Button("Copy") { Platform.copy(turn.text) }
                    }
                }
                if turn.queued {
                    HStack(spacing: 8) {
                        Text("Queued")
                        Button("Remove") { Task { await thread.unqueue(turn) } }
                            .buttonStyle(.plain)
                            .foregroundStyle(ADI.ink2)
                    }
                    .font(ADI.TextStyle.label)
                    .foregroundStyle(ADI.ink3)
                }
            }
            .opacity(turn.queued ? 0.6 : 1)
            .padding(.leading, 56)
            .frame(maxWidth: .infinity, alignment: .trailing)
        } else {
            let hasClosingText = !turn.text.isEmpty && turn.steps.last != .message(turn.text)
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(turn.steps.enumerated()), id: \.offset) { _, step in
                    StepView(step: step, turn: turn.seq, thread: thread, onSendSnippet: onSendSnippet)
                }
                if hasClosingText {
                    MarkdownView(text: turn.text, onSendSnippetMessage: onSendSnippet).equatable()
                        .contextMenu {
                            Button("Copy") { Platform.copy(turn.text) }
                        }
                }
                if turn.pending, turn.text.isEmpty, turn.steps.isEmpty {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.mini)
                        Text("Typing…")
                            .font(ADI.TextStyle.small)
                            .foregroundStyle(ADI.ink3)
                    }
                } else if !turn.pending, let timeText {
                    Text(timeText)
                        .font(ADI.sans(10.5).monospacedDigit())
                        .foregroundStyle(ADI.ink3)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// One thing the agent did inside an answer.
private struct StepView: View {
    let step: Step
    let turn: Int
    let thread: ChatThread
    let onSendSnippet: (String) -> Void

    var body: some View {
        switch step {
        case let .message(text):
            MarkdownView(text: text, onSendSnippetMessage: onSendSnippet).equatable()
        case let .thinking(text):
            ThinkingRow(text: text)
        case let .tool(name, input, output, status):
            VStack(alignment: .leading, spacing: 8) {
                Receipt {
                    ToolDetail(name: name, input: input, output: output, status: status)
                        .padding(10)
                }
                let snippets = InlineSnippet.extractFromOutput(output)
                ForEach(Array(snippets.enumerated()), id: \.offset) { _, snippet in
                    InlineSnippetView(snippet: snippet, onSendMessage: onSendSnippet)
                }
            }
        case let .calls(from, to, count, tools, preview, status):
            let key = ChatThread.key(turn: turn, from: from)
            Receipt {
                Button {
                    Task { await thread.toggle(turn: turn, from: from, to: to) }
                } label: {
                    HStack(spacing: 8) {
                        if thread.expanding.contains(key) {
                            ProgressView().controlSize(.mini)
                        } else {
                            LucideIcon(icon: thread.expanded[key] == nil ? .chevronRight : .chevronDown, size: .sm)
                        }
                        if status == .running { StatusDot(color: ADI.accent) }
                        if status == .error { StatusDot(color: ADI.err) }
                        Text("\(count == 1 ? "1 call" : "\(count) calls") · \(tools.map(toolName).joined(separator: ", "))")
                            .font(ADI.TextStyle.small)
                            .lineLimit(1)
                            .layoutPriority(1)
                        Text(preview.replacingOccurrences(of: "\n", with: " "))
                            .font(ADI.mono(12))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(ADI.ink3)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("calls")
                if let steps = thread.expanded[key] {
                    ForEach(Array(steps.enumerated()), id: \.offset) { _, inner in
                        if case let .tool(name, input, output, status) = inner {
                            Hairline()
                            VStack(alignment: .leading, spacing: 8) {
                                ToolDetail(name: name, input: input, output: output, status: status)
                                let snippets = InlineSnippet.extractFromOutput(output)
                                ForEach(Array(snippets.enumerated()), id: \.offset) { _, snippet in
                                    InlineSnippetView(snippet: snippet, onSendMessage: onSendSnippet)
                                }
                            }
                            .padding(10)
                        }
                    }
                }
            }
        case .unknown:
            EmptyView()
        }
    }
}

/// The frame a tool call sits in (§6): a hairline, radius 8, dim. A receipt, not a message.
private struct Receipt<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(ADI.line, lineWidth: 1))
    }
}

/// A tool's name as people say it: `mcp__adi__Bash` is Bash.
private func toolName(_ raw: String) -> String {
    raw.components(separatedBy: "__").last ?? raw
}

/// One tool call opened up: what it was asked and what came back.
private struct ToolDetail: View {
    let name: String
    let input: String
    let output: String
    let status: ToolStatus
    @State private var full = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if status == .running { StatusDot(color: ADI.accent) }
                if status == .error { StatusDot(color: ADI.err) }
                Text(toolName(name))
                    .font(ADI.sans(13, .medium))
                    .foregroundStyle(ADI.ink2)
            }
            if !argument.isEmpty {
                Text(argument)
                    .font(ADI.mono(12))
                    .foregroundStyle(ADI.code)
                    .lineLimit(full ? nil : 4)
                    .textSelection(.enabled)
            }
            if !output.isEmpty {
                Text(output.trimmingCharacters(in: .whitespacesAndNewlines))
                    .font(ADI.mono(12))
                    .foregroundStyle(ADI.ink3)
                    .lineLimit(full ? 200 : 6)
                    .textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { full.toggle() }
    }

    /// The input as a line a person would recognise. Tools take JSON; most take one string that is
    /// the whole point — a command, a path, a query — so that string is shown rather than its
    /// envelope.
    private var argument: String {
        guard let data = input.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return input }
        for key in ["command", "file_path", "path", "query", "pattern", "url", "prompt"] {
            if let value = object[key] as? String { return value }
        }
        let strings = object.values.compactMap { $0 as? String }
        return object.count == 1 && strings.count == 1 ? strings[0] : input
    }
}

/// The agent's reasoning, folded: there when it is wanted, never in the way of what it said.
private struct ThinkingRow: View {
    let text: String
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                open.toggle()
            } label: {
                HStack(spacing: 8) {
                    LucideIcon(icon: open ? .chevronDown : .chevronRight, size: .sm)
                    Text("Thinking")
                        .font(ADI.TextStyle.small)
                }
                .foregroundStyle(ADI.ink3)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                Text(text)
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink3)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

// MARK: - A question from the agent

/// The agent asked, and the run waits (§6, the ask block): a strong hairline down the left, the
/// questions, the offered answers as tone-shifted chips, and room to say something else.
private struct AskCard: View {
    let ask: Ask
    let submit: ([String]) async -> Void

    @State private var chosen: [Int: Set<String>] = [:]
    @State private var typed: [Int: String] = [:]
    @State private var sending = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(ask.headline.isEmpty ? "The agent asked you" : ask.headline)
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
            if !ask.note.isEmpty {
                MarkdownView(text: ask.note, ink: ADI.ink2).equatable()
            }
            ForEach(Array(ask.questions.enumerated()), id: \.offset) { index, question in
                VStack(alignment: .leading, spacing: 8) {
                    if !question.header.isEmpty {
                        Text(question.header)
                            .font(ADI.TextStyle.label)
                            .foregroundStyle(ADI.ink3)
                    }
                    Text(question.question)
                        .font(ADI.sans(15))
                        .foregroundStyle(ADI.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    ForEach(question.options, id: \.label) { option in
                        let on = chosen[index, default: []].contains(option.label)
                        Button {
                            pick(option.label, for: index, multi: question.multiSelect)
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(option.label)
                                    .font(ADI.sans(14, on ? .medium : .regular))
                                    .foregroundStyle(on ? ADI.ink : ADI.ink2)
                                if !option.description.isEmpty {
                                    Text(option.description)
                                        .font(ADI.TextStyle.label)
                                        .foregroundStyle(ADI.ink3)
                                        .multilineTextAlignment(.leading)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(on ? ADI.bgActive : ADI.chip, in: RoundedRectangle(cornerRadius: ADI.Radius.md))
                            .overlay(
                                RoundedRectangle(cornerRadius: ADI.Radius.md)
                                    .stroke(on ? ADI.lineStrong : Color.clear, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(on ? .isSelected : [])
                    }
                    TextField(
                        question.options.isEmpty ? "Your answer" : "Something else",
                        text: .init(get: { typed[index] ?? "" }, set: { typed[index] = $0 }),
                        axis: .vertical
                    )
                    .lineLimit(1...4)
                    .font(ADI.TextStyle.ui)
                    .foregroundStyle(ADI.ink)
                    .adiField()
                }
            }
            Button(sending ? "Sending…" : "Answer") {
                sending = true
                Task {
                    await submit(replies)
                    sending = false
                }
            }
            .buttonStyle(.adi(.strong))
            .disabled(sending || replies.contains(where: \.isEmpty))
        }
        .padding(.leading, 16)
        .overlay(alignment: .leading) {
            Rectangle().fill(ADI.lineStrong).frame(width: 2)
        }
    }

    private func pick(_ label: String, for index: Int, multi: Bool) {
        var set = chosen[index, default: []]
        if set.contains(label) {
            set.remove(label)
        } else {
            if !multi { set.removeAll() }
            set.insert(label)
        }
        chosen[index] = set
    }

    /// One reply per question: what was ticked, in the order offered, then what was typed — joined
    /// the way the panel's own form joins them.
    private var replies: [String] {
        ask.questions.enumerated().map { index, question in
            var parts = question.options.map(\.label).filter { chosen[index, default: []].contains($0) }
            let extra = (typed[index] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !extra.isEmpty { parts.append(extra) }
            return parts.joined(separator: ", ")
        }
    }
}

/// Presents `ImageEditorView` full-screen on iOS (Telegram-style) and as a sizable sheet on macOS.
private struct ImageEditorPresenter: ViewModifier {
    @Binding var item: ChatView.EditingAttachment?
    let onSave: (UUID, ImageEditState, ChatPlatformImage, Data) -> Void
    let onCancel: () -> Void

    func body(content: Content) -> some View {
        #if os(iOS)
        content.fullScreenCover(item: $item) { target in
            ImageEditorView(
                original: target.original,
                initialState: target.initialState,
                onSave: { newState, rendered, jpeg in
                    onSave(target.id, newState, rendered, jpeg)
                },
                onCancel: onCancel
            )
        }
        #else
        content.sheet(item: $item) { target in
            ImageEditorView(
                original: target.original,
                initialState: target.initialState,
                onSave: { newState, rendered, jpeg in
                    onSave(target.id, newState, rendered, jpeg)
                },
                onCancel: onCancel
            )
            .frame(minWidth: 680, minHeight: 560)
        }
        #endif
    }
}
