import CoreGraphics
import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

// MARK: - Edit state & data model

/// Non-destructive edit state for a pending chat image attachment.
///
/// Annotations are stored in normalized `[0, 1] × [0, 1]` coordinates of the original upright image
/// so cropping or rotating later never loses or drifts existing strokes.
struct ImageEditState: Equatable {
    /// Quarter-turns clockwise (`0`, `1`, `2`, `3`).
    var rotationTurns: Int = 0
    /// Normalized crop rectangle in rotated image space `[0, 1] × [0, 1]`.
    var cropRect: CGRect = CGRect(x: 0, y: 0, width: 1, height: 1)
    /// Drawn strokes and shapes in original upright image normalized coordinates.
    var annotations: [ImageAnnotation] = []

    var normalizedTurns: Int {
        ((rotationTurns % 4) + 4) % 4
    }

    var isCropped: Bool {
        abs(cropRect.minX) > 0.002
            || abs(cropRect.minY) > 0.002
            || abs(cropRect.width - 1) > 0.002
            || abs(cropRect.height - 1) > 0.002
    }

    var isModified: Bool {
        normalizedTurns != 0 || isCropped || !annotations.isEmpty
    }
}

struct ImageAnnotation: Identifiable, Equatable {
    enum Tool: String, CaseIterable, Equatable {
        case pen
        case highlighter
        case arrow
        case ellipse
        case rectangle

        var icon: Lucide {
            switch self {
            case .pen: .pencil
            case .highlighter: .highlighter
            case .arrow: .arrowUpRight
            case .ellipse: .circle
            case .rectangle: .square
            }
        }

        var label: String {
            switch self {
            case .pen: "Pen"
            case .highlighter: "Marker"
            case .arrow: "Arrow"
            case .ellipse: "Circle"
            case .rectangle: "Rectangle"
            }
        }

        var isFreehand: Bool {
            self == .pen || self == .highlighter
        }
    }

    let id: UUID
    let tool: Tool
    let colorHex: UInt32
    let opacity: Double
    /// Stroke width as a fraction of `min(originalWidth, originalHeight)`.
    let widthFraction: CGFloat
    /// Normalized points in original upright image space `[0, 1] × [0, 1]`.
    var points: [CGPoint]
}

// MARK: - Platform image helpers

extension ChatPlatformImage {
    /// Pixel dimensions of the underlying image.
    var editorPixelSize: CGSize {
        #if os(iOS)
        if let cg = cgImage {
            return CGSize(width: cg.width, height: cg.height)
        }
        return CGSize(width: max(1, size.width * scale), height: max(1, size.height * scale))
        #else
        if let cg = editorCGImage {
            return CGSize(width: cg.width, height: cg.height)
        }
        return CGSize(width: max(1, size.width), height: max(1, size.height))
        #endif
    }

    var editorCGImage: CGImage? {
        #if os(iOS)
        cgImage
        #else
        cgImage(forProposedRect: nil, context: nil, hints: nil)
        #endif
    }

    /// Normalize EXIF orientation to `.up` at 1x pixel scale so `size` and `cgImage` always match.
    func normalizedUpForEditor() -> ChatPlatformImage {
        #if os(iOS)
        if imageOrientation == .up, scale == 1, cgImage != nil {
            return self
        }
        let targetSize = CGSize(
            width: max(1, floor(size.width * scale)),
            height: max(1, floor(size.height * scale))
        )
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        return renderer.image { _ in
            draw(in: CGRect(origin: .zero, size: targetSize))
        }
        #else
        return self
        #endif
    }

    func editorJPEGData(quality: CGFloat = 0.85) -> Data? {
        #if os(iOS)
        return jpegData(compressionQuality: quality)
        #else
        guard let cg = editorCGImage else { return nil }
        let rep = NSBitmapImageRep(cgImage: cg)
        return rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
        #endif
    }
}

// MARK: - Pure coordinate geometry & shared path builder

enum ImageEditGeometry {
    static func rotatedSize(of baseSize: CGSize, turns: Int) -> CGSize {
        let t = ((turns % 4) + 4) % 4
        return t % 2 == 1
            ? CGSize(width: baseSize.height, height: baseSize.width)
            : baseSize
    }

    /// Original upright `[0, 1]^2` -> rotated `[0, 1]^2` (top-left origin, Y downward).
    static func fromOriginal(_ pt: CGPoint, turns: Int) -> CGPoint {
        switch ((turns % 4) + 4) % 4 {
        case 1: CGPoint(x: 1 - pt.y, y: pt.x)
        case 2: CGPoint(x: 1 - pt.x, y: 1 - pt.y)
        case 3: CGPoint(x: pt.y, y: 1 - pt.x)
        default: pt
        }
    }

    /// Rotated `[0, 1]^2` -> original upright `[0, 1]^2`.
    static func toOriginal(_ pt: CGPoint, turns: Int) -> CGPoint {
        switch ((turns % 4) + 4) % 4 {
        case 1: CGPoint(x: pt.y, y: 1 - pt.x)
        case 2: CGPoint(x: 1 - pt.x, y: 1 - pt.y)
        case 3: CGPoint(x: 1 - pt.y, y: pt.x)
        default: pt
        }
    }

    static func rotateCropCW(_ rect: CGRect) -> CGRect {
        CGRect(
            x: 1 - rect.maxY,
            y: rect.minX,
            width: rect.height,
            height: rect.width
        )
    }

    static func rotateCropCCW(_ rect: CGRect) -> CGRect {
        CGRect(
            x: rect.minY,
            y: 1 - rect.maxX,
            width: rect.height,
            height: rect.width
        )
    }

    /// Aspect-fit a content size inside a container rect, centered.
    static func aspectFitRect(contentSize: CGSize, in container: CGRect) -> CGRect {
        guard contentSize.width > 0, contentSize.height > 0,
              container.width > 0, container.height > 0
        else { return .zero }
        let scale = min(container.width / contentSize.width, container.height / contentSize.height)
        let w = contentSize.width * scale
        let h = contentSize.height * scale
        return CGRect(
            x: container.midX - w / 2,
            y: container.midY - h / 2,
            width: w,
            height: h
        )
    }

    /// Map an original normalized point into a target rect displaying `cropRect` of the rotated image.
    static func mapToRect(
        _ origPt: CGPoint,
        turns: Int,
        cropRect: CGRect,
        targetRect: CGRect
    ) -> CGPoint {
        let rot = fromOriginal(origPt, turns: turns)
        let nx = (rot.x - cropRect.minX) / max(cropRect.width, 0.0001)
        let ny = (rot.y - cropRect.minY) / max(cropRect.height, 0.0001)
        return CGPoint(
            x: targetRect.minX + nx * targetRect.width,
            y: targetRect.minY + ny * targetRect.height
        )
    }

    /// Map a point in a target rect displaying `cropRect` of the rotated image back to original `[0, 1]^2`.
    static func mapFromRect(
        _ viewPt: CGPoint,
        turns: Int,
        cropRect: CGRect,
        targetRect: CGRect
    ) -> CGPoint {
        let nx = (viewPt.x - targetRect.minX) / max(targetRect.width, 0.0001)
        let ny = (viewPt.y - targetRect.minY) / max(targetRect.height, 0.0001)
        let rot = CGPoint(
            x: cropRect.minX + nx * cropRect.width,
            y: cropRect.minY + ny * cropRect.height
        )
        return toOriginal(rot, turns: turns)
    }

    /// Points on screen (or pixels in export) per 1 pixel of the original image.
    static func pixelScale(
        origSize: CGSize,
        turns: Int,
        cropRect: CGRect,
        targetRect: CGRect
    ) -> CGFloat {
        let rot = rotatedSize(of: origSize, turns: turns)
        let visibleW = max(1, cropRect.width * rot.width)
        return targetRect.width / visibleW
    }

    /// Shared SwiftUI/CoreGraphics stroke path so the live preview and exported JPEG match exactly.
    static func strokePath(
        for annotation: ImageAnnotation,
        origSize: CGSize,
        turns: Int,
        cropRect: CGRect,
        targetRect: CGRect,
        lineWidth: CGFloat
    ) -> Path {
        let mapped = annotation.points.map {
            mapToRect($0, turns: turns, cropRect: cropRect, targetRect: targetRect)
        }
        var path = Path()
        guard let first = mapped.first else { return path }

        switch annotation.tool {
        case .pen, .highlighter:
            if mapped.count == 1 {
                path.move(to: first)
                path.addLine(to: CGPoint(x: first.x + 0.5, y: first.y))
            } else if mapped.count == 2 {
                path.move(to: first)
                path.addLine(to: mapped[1])
            } else {
                path.move(to: first)
                for i in 1 ..< (mapped.count - 1) {
                    let cur = mapped[i]
                    let next = mapped[i + 1]
                    let mid = CGPoint(x: (cur.x + next.x) / 2, y: (cur.y + next.y) / 2)
                    path.addQuadCurve(to: mid, control: cur)
                }
                if let last = mapped.last {
                    path.addLine(to: last)
                }
            }

        case .arrow:
            guard let end = mapped.last else { return path }
            let dx = end.x - first.x
            let dy = end.y - first.y
            let dist = hypot(dx, dy)
            path.move(to: first)
            path.addLine(to: end)
            if dist > 2 {
                let angle = atan2(dy, dx)
                let head = max(lineWidth * 3.0, min(dist * 0.35, lineWidth * 5.2))
                let spread = CGFloat.pi / 6
                let left = CGPoint(
                    x: end.x - cos(angle - spread) * head,
                    y: end.y - sin(angle - spread) * head
                )
                let right = CGPoint(
                    x: end.x - cos(angle + spread) * head,
                    y: end.y - sin(angle + spread) * head
                )
                path.move(to: left)
                path.addLine(to: end)
                path.addLine(to: right)
            }

        case .ellipse:
            guard let end = mapped.last else { return path }
            let rect = CGRect(
                x: min(first.x, end.x),
                y: min(first.y, end.y),
                width: abs(end.x - first.x),
                height: abs(end.y - first.y)
            )
            if rect.width > 0.5 || rect.height > 0.5 {
                path.addEllipse(in: rect)
            }

        case .rectangle:
            guard let end = mapped.last else { return path }
            let rect = CGRect(
                x: min(first.x, end.x),
                y: min(first.y, end.y),
                width: abs(end.x - first.x),
                height: abs(end.y - first.y)
            )
            if rect.width > 0.5 || rect.height > 0.5 {
                let corner = min(10, min(rect.width, rect.height) * 0.18)
                path.addRoundedRect(in: rect, cornerSize: CGSize(width: corner, height: corner))
            }
        }
        return path
    }
}

// MARK: - Cross-platform renderer

enum ImageEditRenderer {
    /// Render the rotated & cropped base photo (optionally with annotations) capped at `maxSide`.
    static func render(
        original: ChatPlatformImage,
        turns: Int,
        cropRect: CGRect,
        annotations: [ImageAnnotation],
        maxSide: CGFloat
    ) -> ChatPlatformImage? {
        let upright = original.normalizedUpForEditor()
        let origSize = upright.editorPixelSize
        let normTurns = ((turns % 4) + 4) % 4
        let rotSize = ImageEditGeometry.rotatedSize(of: origSize, turns: normTurns)

        let cropPixels = CGRect(
            x: cropRect.minX * rotSize.width,
            y: cropRect.minY * rotSize.height,
            width: max(1, cropRect.width * rotSize.width),
            height: max(1, cropRect.height * rotSize.height)
        )
        let outputScale = min(1, maxSide / max(cropPixels.width, cropPixels.height, 1))
        let outSize = CGSize(
            width: max(1, floor(cropPixels.width * outputScale)),
            height: max(1, floor(cropPixels.height * outputScale))
        )
        let targetRect = CGRect(origin: .zero, size: outSize)

        let drawScene: (CGContext) -> Void = { ctx in
            ctx.interpolationQuality = .high
            ctx.saveGState()
            ctx.scaleBy(x: outputScale, y: outputScale)
            ctx.translateBy(x: -cropPixels.minX, y: -cropPixels.minY)
            switch normTurns {
            case 1:
                ctx.translateBy(x: origSize.height, y: 0)
                ctx.rotate(by: .pi / 2)
            case 2:
                ctx.translateBy(x: origSize.width, y: origSize.height)
                ctx.rotate(by: .pi)
            case 3:
                ctx.translateBy(x: 0, y: origSize.width)
                ctx.rotate(by: -.pi / 2)
            default:
                break
            }
            #if os(iOS)
            upright.draw(in: CGRect(origin: .zero, size: origSize))
            #else
            if let cg = upright.editorCGImage {
                // The bitmap context below is flipped Y-down to match SwiftUI; flip locally so
                // `CGContext.draw(_:in:)` renders the photo right-side up.
                ctx.translateBy(x: 0, y: origSize.height)
                ctx.scaleBy(x: 1, y: -1)
                ctx.draw(cg, in: CGRect(origin: .zero, size: origSize))
            }
            #endif
            ctx.restoreGState()

            let scale = ImageEditGeometry.pixelScale(
                origSize: origSize,
                turns: normTurns,
                cropRect: cropRect,
                targetRect: targetRect
            )
            let minOrig = min(origSize.width, origSize.height)
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)

            for ann in annotations {
                let lineWidth = max(1, ann.widthFraction * minOrig * scale)
                let path = ImageEditGeometry.strokePath(
                    for: ann,
                    origSize: origSize,
                    turns: normTurns,
                    cropRect: cropRect,
                    targetRect: targetRect,
                    lineWidth: lineWidth
                )
                ctx.saveGState()
                ctx.setStrokeColor(cgColor(hex: ann.colorHex, alpha: ann.opacity))
                ctx.setLineWidth(lineWidth)
                ctx.addPath(path.cgPath)
                ctx.strokePath()
                ctx.restoreGState()
            }
        }

        #if os(iOS)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: outSize, format: format)
        return renderer.image { rendererCtx in
            drawScene(rendererCtx.cgContext)
        }
        #else
        let width = Int(outSize.width)
        let height = Int(outSize.height)
        guard width > 0, height > 0,
              let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil,
                  width: width,
                  height: height,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: colorSpace,
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              )
        else { return nil }
        ctx.translateBy(x: 0, y: outSize.height)
        ctx.scaleBy(x: 1, y: -1)
        drawScene(ctx)
        guard let cg = ctx.makeImage() else { return nil }
        return NSImage(cgImage: cg, size: outSize)
        #endif
    }

    static func renderFinal(
        original: ChatPlatformImage,
        state: ImageEditState,
        maxSide: CGFloat = 2048
    ) -> (image: ChatPlatformImage, jpegData: Data)? {
        guard let image = render(
            original: original,
            turns: state.normalizedTurns,
            cropRect: state.cropRect,
            annotations: state.annotations,
            maxSide: maxSide
        ),
            let jpeg = image.editorJPEGData(quality: 0.85)
        else { return nil }
        return (image, jpeg)
    }

    private static func cgColor(hex: UInt32, alpha: Double) -> CGColor {
        let r = CGFloat((hex >> 16) & 0xFF) / 255
        let g = CGFloat((hex >> 8) & 0xFF) / 255
        let b = CGFloat(hex & 0xFF) / 255
        return CGColor(srgbRed: r, green: g, blue: b, alpha: CGFloat(alpha))
    }
}

// MARK: - Aspect ratios & crop handle math

private enum CropAspectPreset: String, CaseIterable, Identifiable {
    case free = "Free"
    case original = "Original"
    case square = "1:1"
    case r4x3 = "4:3"
    case r16x9 = "16:9"
    case r3x4 = "3:4"
    case r9x16 = "9:16"

    var id: String { rawValue }

    func targetRatio(for rotatedSize: CGSize) -> CGFloat? {
        switch self {
        case .free: nil
        case .original: rotatedSize.width / max(rotatedSize.height, 1)
        case .square: 1
        case .r4x3: 4.0 / 3.0
        case .r16x9: 16.0 / 9.0
        case .r3x4: 3.0 / 4.0
        case .r9x16: 9.0 / 16.0
        }
    }

    func centeredCropRect(for rotatedSize: CGSize) -> CGRect {
        guard let target = targetRatio(for: rotatedSize) else {
            return CGRect(x: 0, y: 0, width: 1, height: 1)
        }
        let imgRatio = rotatedSize.width / max(rotatedSize.height, 1)
        let w: CGFloat
        let h: CGFloat
        if target >= imgRatio {
            w = 1
            h = min(1, imgRatio / target)
        } else {
            h = 1
            w = min(1, target / imgRatio)
        }
        return CGRect(x: (1 - w) / 2, y: (1 - h) / 2, width: w, height: h)
    }
}

private enum CropHandle: Equatable {
    case topLeft, topRight, bottomLeft, bottomRight
    case top, bottom, left, right
    case move

    static func hitTest(_ pt: CGPoint, in rect: CGRect) -> CropHandle? {
        let cornerRadius: CGFloat = 30
        let corners: [(CropHandle, CGPoint)] = [
            (.topLeft, CGPoint(x: rect.minX, y: rect.minY)),
            (.topRight, CGPoint(x: rect.maxX, y: rect.minY)),
            (.bottomLeft, CGPoint(x: rect.minX, y: rect.maxY)),
            (.bottomRight, CGPoint(x: rect.maxX, y: rect.maxY)),
        ]
        var bestCorner: (CropHandle, CGFloat)?
        for (handle, c) in corners {
            let d = hypot(pt.x - c.x, pt.y - c.y)
            if d <= cornerRadius, bestCorner == nil || d < bestCorner!.1 {
                bestCorner = (handle, d)
            }
        }
        if let best = bestCorner { return best.0 }

        let edgeMargin: CGFloat = 22
        if abs(pt.y - rect.minY) <= edgeMargin, pt.x >= rect.minX - edgeMargin, pt.x <= rect.maxX + edgeMargin {
            return .top
        }
        if abs(pt.y - rect.maxY) <= edgeMargin, pt.x >= rect.minX - edgeMargin, pt.x <= rect.maxX + edgeMargin {
            return .bottom
        }
        if abs(pt.x - rect.minX) <= edgeMargin, pt.y >= rect.minY - edgeMargin, pt.y <= rect.maxY + edgeMargin {
            return .left
        }
        if abs(pt.x - rect.maxX) <= edgeMargin, pt.y >= rect.minY - edgeMargin, pt.y <= rect.maxY + edgeMargin {
            return .right
        }
        if rect.insetBy(dx: -8, dy: -8).contains(pt) {
            return .move
        }
        return nil
    }
}

// MARK: - Telegram-style image editor view

struct ImageEditorView: View {
    enum EditorMode: String, CaseIterable {
        case draw
        case crop
    }

    let original: ChatPlatformImage
    let onSave: (ImageEditState, ChatPlatformImage, Data) -> Void
    let onCancel: () -> Void

    @State private var state: ImageEditState
    @State private var undoStack: [ImageEditState] = []
    @State private var redoStack: [ImageEditState] = []
    @State private var mode: EditorMode = .draw

    // Draw controls
    @State private var selectedTool: ImageAnnotation.Tool = .pen
    @State private var selectedColorHex: UInt32 = 0xFF3B30
    @State private var strokeSizeIndex: Int = 1
    @State private var activeAnnotation: ImageAnnotation?
    @State private var lastDragScreenPoint: CGPoint?

    // Crop controls
    @State private var selectedAspect: CropAspectPreset = .free
    @State private var activeCropHandle: CropHandle?
    @State private var cropDragStartState: ImageEditState?

    // Cached display bitmaps so finger drawing runs at 120Hz without re-rendering the base photo.
    @State private var drawBaseImage: ChatPlatformImage?
    @State private var cropBaseImage: ChatPlatformImage?
    @State private var saving = false

    private let uprightOriginal: ChatPlatformImage
    private let origSize: CGSize

    private static let palette: [(name: String, hex: UInt32)] = [
        ("Red", 0xFF3B30),
        ("Orange", 0xE8532A),
        ("Yellow", 0xFFCC00),
        ("Green", 0x34C759),
        ("Blue", 0x32ADE6),
        ("White", 0xFFFFFF),
        ("Black", 0x111111),
    ]

    private static let penSizes: [CGFloat] = [3.5, 6.5, 11.5]
    private static let highlighterSizes: [CGFloat] = [14, 22, 32]

    init(
        original: ChatPlatformImage,
        initialState: ImageEditState = ImageEditState(),
        initialMode: EditorMode = .draw,
        onSave: @escaping (ImageEditState, ChatPlatformImage, Data) -> Void,
        onCancel: @escaping () -> Void
    ) {
        let up = original.normalizedUpForEditor()
        self.original = original
        self.uprightOriginal = up
        self.origSize = up.editorPixelSize
        self.onSave = onSave
        self.onCancel = onCancel
        _state = State(initialValue: initialState)
        _mode = State(initialValue: initialMode)
    }

    private var rotatedSize: CGSize {
        ImageEditGeometry.rotatedSize(of: origSize, turns: state.normalizedTurns)
    }

    private var croppedPixelDimensions: (w: Int, h: Int) {
        let w = max(1, Int(round(state.cropRect.width * rotatedSize.width)))
        let h = max(1, Int(round(state.cropRect.height * rotatedSize.height)))
        return (w, h)
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            stage
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            bottomControls
        }
        .background(Color.black.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .onAppear {
            rebuildDisplayImages()
        }
        .onChange(of: state.rotationTurns) { _, _ in
            rebuildDisplayImages()
        }
        .onChange(of: mode) { _, newMode in
            if newMode == .draw {
                rebuildDrawBaseImage()
            } else {
                rebuildCropBaseImage()
            }
        }
    }

    // MARK: Top bar

    private var topBar: some View {
        HStack(spacing: 8) {
            Button("Cancel") {
                onCancel()
            }
            .font(ADI.TextStyle.button)
            .foregroundStyle(ADI.ink2)
            .lineLimit(1)
            .fixedSize()
            .buttonStyle(.plain)

            Spacer(minLength: 4)

            HStack(spacing: 4) {
                Button {
                    performUndo()
                } label: {
                    LucideIcon(icon: .undo2, size: .md, label: "Undo")
                        .foregroundStyle(undoStack.isEmpty ? ADI.ink3.opacity(0.45) : ADI.ink)
                        .frame(width: 34, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(undoStack.isEmpty)

                Button {
                    performRedo()
                } label: {
                    LucideIcon(icon: .redo2, size: .md, label: "Redo")
                        .foregroundStyle(redoStack.isEmpty ? ADI.ink3.opacity(0.45) : ADI.ink)
                        .frame(width: 34, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(redoStack.isEmpty)

                if state.isModified {
                    Button("Reset") {
                        pushUndo(state)
                        state = ImageEditState()
                        selectedAspect = .free
                        rebuildDisplayImages()
                        lightHaptic()
                    }
                    .font(ADI.sans(13, .medium))
                    .foregroundStyle(ADI.ink2)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(ADI.chip, in: Capsule())
                    .buttonStyle(.plain)
                }
            }

            Spacer(minLength: 4)

            Button {
                commitAndSave()
            } label: {
                HStack(spacing: 5) {
                    if saving {
                        ProgressView().controlSize(.mini).tint(.white)
                    } else {
                        LucideIcon(icon: .check, size: .sm)
                        Text("Done")
                    }
                }
                .font(ADI.sans(13.5, .semibold))
                .foregroundStyle(ADI.onAccent)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(ADI.accent, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(saving)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(ADI.bgSide, ignoresSafeAreaEdges: .top)
        .overlay(alignment: .bottom) { Hairline() }
    }

    // MARK: Center canvas stage

    private var stage: some View {
        GeometryReader { geo in
            let pad: CGFloat = mode == .crop ? 24 : 10
            let bounds = CGRect(
                x: pad,
                y: pad,
                width: max(1, geo.size.width - pad * 2),
                height: max(1, geo.size.height - pad * 2)
            )
            ZStack {
                Color.black
                if mode == .draw {
                    drawStage(in: bounds)
                        .frame(width: geo.size.width, height: geo.size.height)
                } else {
                    cropStage(in: bounds)
                        .frame(width: geo.size.width, height: geo.size.height)
                }
            }
            .frame(width: geo.size.width, height: geo.size.height)
            .clipped()
        }
    }

    private func drawStage(in bounds: CGRect) -> some View {
        let visibleContentSize = CGSize(
            width: max(1, state.cropRect.width * rotatedSize.width),
            height: max(1, state.cropRect.height * rotatedSize.height)
        )
        let imageFrame = ImageEditGeometry.aspectFitRect(contentSize: visibleContentSize, in: bounds)
        let baseImg = drawBaseImage ?? uprightOriginal

        return ZStack(alignment: .topLeading) {
            platformImageView(baseImg)
                .frame(width: imageFrame.width, height: imageFrame.height)
                .position(x: imageFrame.midX, y: imageFrame.midY)

            Canvas { context, _ in
                drawAnnotations(
                    state.annotations + (activeAnnotation.map { [$0] } ?? []),
                    in: &context,
                    cropRect: state.cropRect,
                    targetRect: imageFrame
                )
            }
            .clipShape(
                Path(imageFrame)
            )
        }
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 0, coordinateSpace: .local)
                .onChanged { value in
                    handleDrawChanged(value, imageFrame: imageFrame)
                }
                .onEnded { value in
                    handleDrawEnded(value, imageFrame: imageFrame)
                }
        )
    }

    private func cropStage(in bounds: CGRect) -> some View {
        let fullFrame = ImageEditGeometry.aspectFitRect(contentSize: rotatedSize, in: bounds)
        let fullCrop = CGRect(x: 0, y: 0, width: 1, height: 1)
        let cropViewRect = CGRect(
            x: fullFrame.minX + state.cropRect.minX * fullFrame.width,
            y: fullFrame.minY + state.cropRect.minY * fullFrame.height,
            width: state.cropRect.width * fullFrame.width,
            height: state.cropRect.height * fullFrame.height
        )
        let baseImg = cropBaseImage ?? uprightOriginal

        return ZStack(alignment: .topLeading) {
            platformImageView(baseImg)
                .frame(width: fullFrame.width, height: fullFrame.height)
                .position(x: fullFrame.midX, y: fullFrame.midY)

            if !state.annotations.isEmpty {
                Canvas { context, _ in
                    drawAnnotations(
                        state.annotations,
                        in: &context,
                        cropRect: fullCrop,
                        targetRect: fullFrame
                    )
                }
                .clipShape(Path(fullFrame))
                .allowsHitTesting(false)
            }

            CropOverlayView(
                fullFrame: fullFrame,
                cropRect: cropViewRect,
                dragging: activeCropHandle != nil
            )
            .allowsHitTesting(false)
        }
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 0, coordinateSpace: .local)
                .onChanged { value in
                    handleCropChanged(value, fullFrame: fullFrame)
                }
                .onEnded { _ in
                    handleCropEnded()
                }
        )
    }

    private func drawAnnotations(
        _ list: [ImageAnnotation],
        in context: inout GraphicsContext,
        cropRect: CGRect,
        targetRect: CGRect
    ) {
        let scale = ImageEditGeometry.pixelScale(
            origSize: origSize,
            turns: state.normalizedTurns,
            cropRect: cropRect,
            targetRect: targetRect
        )
        let minOrig = min(origSize.width, origSize.height)
        for ann in list {
            let lineWidth = max(1, ann.widthFraction * minOrig * scale)
            let path = ImageEditGeometry.strokePath(
                for: ann,
                origSize: origSize,
                turns: state.normalizedTurns,
                cropRect: cropRect,
                targetRect: targetRect,
                lineWidth: lineWidth
            )
            let style = StrokeStyle(lineWidth: lineWidth, lineCap: .round, lineJoin: .round)
            context.stroke(path, with: .color(Color(hex: ann.colorHex).opacity(ann.opacity)), style: style)
        }
    }

    // MARK: Draw gesture handling

    private func handleDrawChanged(_ value: DragGesture.Value, imageFrame: CGRect) {
        guard imageFrame.width > 1, imageFrame.height > 1 else { return }

        if activeAnnotation == nil {
            // Allow starting slightly outside the photo border (14pt) so edge circles feel natural.
            guard imageFrame.insetBy(dx: -14, dy: -14).contains(value.startLocation) else { return }
            let clampedStart = clampPoint(value.startLocation, to: imageFrame)
            let origStart = ImageEditGeometry.mapFromRect(
                clampedStart,
                turns: state.normalizedTurns,
                cropRect: state.cropRect,
                targetRect: imageFrame
            )
            let scale = ImageEditGeometry.pixelScale(
                origSize: origSize,
                turns: state.normalizedTurns,
                cropRect: state.cropRect,
                targetRect: imageFrame
            )
            let minOrig = max(1, min(origSize.width, origSize.height))
            let screenWidth = currentScreenStrokeWidth
            let widthFraction = screenWidth / max(1, minOrig * scale)
            activeAnnotation = ImageAnnotation(
                id: UUID(),
                tool: selectedTool,
                colorHex: selectedColorHex,
                opacity: selectedTool == .highlighter ? 0.42 : 1.0,
                widthFraction: widthFraction,
                points: selectedTool.isFreehand ? [origStart] : [origStart, origStart]
            )
            lastDragScreenPoint = clampedStart
        }

        guard var current = activeAnnotation else { return }
        let clampedNow = clampPoint(value.location, to: imageFrame)
        let origNow = ImageEditGeometry.mapFromRect(
            clampedNow,
            turns: state.normalizedTurns,
            cropRect: state.cropRect,
            targetRect: imageFrame
        )

        if current.tool.isFreehand {
            if let prev = lastDragScreenPoint,
               hypot(clampedNow.x - prev.x, clampedNow.y - prev.y) < 2.0
            {
                return
            }
            current.points.append(origNow)
            lastDragScreenPoint = clampedNow
        } else {
            if current.points.count >= 2 {
                current.points[1] = origNow
            } else {
                current.points.append(origNow)
            }
        }
        activeAnnotation = current
    }

    private func handleDrawEnded(_ value: DragGesture.Value, imageFrame: CGRect) {
        defer {
            activeAnnotation = nil
            lastDragScreenPoint = nil
        }
        guard let finished = activeAnnotation else { return }
        // Ignore zero-size shape taps, while keeping single-tap dots for pen/highlighter.
        if !finished.tool.isFreehand, finished.points.count >= 2 {
            let p0 = ImageEditGeometry.mapToRect(
                finished.points[0], turns: state.normalizedTurns, cropRect: state.cropRect, targetRect: imageFrame)
            let p1 = ImageEditGeometry.mapToRect(
                finished.points[1], turns: state.normalizedTurns, cropRect: state.cropRect, targetRect: imageFrame)
            if hypot(p1.x - p0.x, p1.y - p0.y) < 4 { return }
        }
        pushUndo(state)
        state.annotations.append(finished)
    }

    private var currentScreenStrokeWidth: CGFloat {
        let sizes = selectedTool == .highlighter ? Self.highlighterSizes : Self.penSizes
        return sizes[min(max(strokeSizeIndex, 0), sizes.count - 1)]
    }

    private func clampPoint(_ pt: CGPoint, to rect: CGRect) -> CGPoint {
        CGPoint(
            x: min(max(pt.x, rect.minX), rect.maxX),
            y: min(max(pt.y, rect.minY), rect.maxY)
        )
    }

    // MARK: Crop gesture handling

    private func handleCropChanged(_ value: DragGesture.Value, fullFrame: CGRect) {
        guard fullFrame.width > 1, fullFrame.height > 1 else { return }

        if activeCropHandle == nil {
            let cropViewRect = CGRect(
                x: fullFrame.minX + state.cropRect.minX * fullFrame.width,
                y: fullFrame.minY + state.cropRect.minY * fullFrame.height,
                width: state.cropRect.width * fullFrame.width,
                height: state.cropRect.height * fullFrame.height
            )
            guard let handle = CropHandle.hitTest(value.startLocation, in: cropViewRect) else { return }
            activeCropHandle = handle
            cropDragStartState = state
        }

        guard let handle = activeCropHandle, let startState = cropDragStartState else { return }
        let rot = rotatedSize
        let startPx = CGRect(
            x: startState.cropRect.minX * rot.width,
            y: startState.cropRect.minY * rot.height,
            width: startState.cropRect.width * rot.width,
            height: startState.cropRect.height * rot.height
        )
        let dxPx = (value.translation.width / fullFrame.width) * rot.width
        let dyPx = (value.translation.height / fullFrame.height) * rot.height
        let minSidePx = max(48 * (rot.width / fullFrame.width), min(rot.width, rot.height) * 0.08)

        let updatedPx = solveCropDrag(
            start: startPx,
            handle: handle,
            dx: dxPx,
            dy: dyPx,
            bounds: rot,
            minSide: minSidePx,
            lockedRatio: selectedAspect.targetRatio(for: rot)
        )
        state.cropRect = CGRect(
            x: updatedPx.minX / rot.width,
            y: updatedPx.minY / rot.height,
            width: updatedPx.width / rot.width,
            height: updatedPx.height / rot.height
        )
    }

    private func handleCropEnded() {
        if let startState = cropDragStartState, startState.cropRect != state.cropRect {
            pushUndo(startState)
            rebuildDrawBaseImage()
        }
        activeCropHandle = nil
        cropDragStartState = nil
    }

    private func solveCropDrag(
        start: CGRect,
        handle: CropHandle,
        dx: CGFloat,
        dy: CGFloat,
        bounds: CGSize,
        minSide: CGFloat,
        lockedRatio: CGFloat?
    ) -> CGRect {
        let maxW = bounds.width
        let maxH = bounds.height

        if handle == .move {
            let nx = min(max(0, start.minX + dx), max(0, maxW - start.width))
            let ny = min(max(0, start.minY + dy), max(0, maxH - start.height))
            return CGRect(x: nx, y: ny, width: start.width, height: start.height)
        }

        if let ratio = lockedRatio {
            return solveLockedCropDrag(
                start: start,
                handle: handle,
                dx: dx,
                dy: dy,
                maxW: maxW,
                maxH: maxH,
                minSide: minSide,
                ratio: ratio
            )
        }

        var left = start.minX
        var right = start.maxX
        var top = start.minY
        var bottom = start.maxY

        switch handle {
        case .topLeft:
            left = min(max(0, start.minX + dx), right - minSide)
            top = min(max(0, start.minY + dy), bottom - minSide)
        case .topRight:
            right = max(min(maxW, start.maxX + dx), left + minSide)
            top = min(max(0, start.minY + dy), bottom - minSide)
        case .bottomLeft:
            left = min(max(0, start.minX + dx), right - minSide)
            bottom = max(min(maxH, start.maxY + dy), top + minSide)
        case .bottomRight:
            right = max(min(maxW, start.maxX + dx), left + minSide)
            bottom = max(min(maxH, start.maxY + dy), top + minSide)
        case .top:
            top = min(max(0, start.minY + dy), bottom - minSide)
        case .bottom:
            bottom = max(min(maxH, start.maxY + dy), top + minSide)
        case .left:
            left = min(max(0, start.minX + dx), right - minSide)
        case .right:
            right = max(min(maxW, start.maxX + dx), left + minSide)
        case .move:
            break
        }
        return CGRect(x: left, y: top, width: right - left, height: bottom - top)
    }

    private func solveLockedCropDrag(
        start: CGRect,
        handle: CropHandle,
        dx: CGFloat,
        dy: CGFloat,
        maxW: CGFloat,
        maxH: CGFloat,
        minSide: CGFloat,
        ratio: CGFloat
    ) -> CGRect {
        let minW = max(minSide, minSide * ratio)
        let minH = minW / ratio

        // Anchor opposite corner/center depending on which handle was grabbed.
        switch handle {
        case .bottomRight:
            let anchorX = start.minX
            let anchorY = start.minY
            let maxAvailW = min(maxW - anchorX, (maxH - anchorY) * ratio)
            let desiredW = abs(dx) >= abs(dy) * ratio ? start.width + dx : (start.height + dy) * ratio
            let w = min(max(minW, desiredW), max(minW, maxAvailW))
            return CGRect(x: anchorX, y: anchorY, width: w, height: w / ratio)

        case .topLeft:
            let anchorX = start.maxX
            let anchorY = start.maxY
            let maxAvailW = min(anchorX, anchorY * ratio)
            let desiredW = abs(dx) >= abs(dy) * ratio ? start.width - dx : (start.height - dy) * ratio
            let w = min(max(minW, desiredW), max(minW, maxAvailW))
            let h = w / ratio
            return CGRect(x: anchorX - w, y: anchorY - h, width: w, height: h)

        case .topRight:
            let anchorX = start.minX
            let anchorY = start.maxY
            let maxAvailW = min(maxW - anchorX, anchorY * ratio)
            let desiredW = abs(dx) >= abs(dy) * ratio ? start.width + dx : (start.height - dy) * ratio
            let w = min(max(minW, desiredW), max(minW, maxAvailW))
            let h = w / ratio
            return CGRect(x: anchorX, y: anchorY - h, width: w, height: h)

        case .bottomLeft:
            let anchorX = start.maxX
            let anchorY = start.minY
            let maxAvailW = min(anchorX, (maxH - anchorY) * ratio)
            let desiredW = abs(dx) >= abs(dy) * ratio ? start.width - dx : (start.height + dy) * ratio
            let w = min(max(minW, desiredW), max(minW, maxAvailW))
            let h = w / ratio
            return CGRect(x: anchorX - w, y: anchorY, width: w, height: h)

        case .left:
            let anchorX = start.maxX
            let midY = start.midY
            let maxHFromMid = min(midY, maxH - midY) * 2
            let maxAvailW = min(anchorX, maxHFromMid * ratio)
            let w = min(max(minW, start.width - dx), max(minW, maxAvailW))
            let h = w / ratio
            return CGRect(x: anchorX - w, y: midY - h / 2, width: w, height: h)

        case .right:
            let anchorX = start.minX
            let midY = start.midY
            let maxHFromMid = min(midY, maxH - midY) * 2
            let maxAvailW = min(maxW - anchorX, maxHFromMid * ratio)
            let w = min(max(minW, start.width + dx), max(minW, maxAvailW))
            let h = w / ratio
            return CGRect(x: anchorX, y: midY - h / 2, width: w, height: h)

        case .top:
            let anchorY = start.maxY
            let midX = start.midX
            let maxWFromMid = min(midX, maxW - midX) * 2
            let maxAvailH = min(anchorY, maxWFromMid / ratio)
            let h = min(max(minH, start.height - dy), max(minH, maxAvailH))
            let w = h * ratio
            return CGRect(x: midX - w / 2, y: anchorY - h, width: w, height: h)

        case .bottom:
            let anchorY = start.minY
            let midX = start.midX
            let maxWFromMid = min(midX, maxW - midX) * 2
            let maxAvailH = min(maxH - anchorY, maxWFromMid / ratio)
            let h = min(max(minH, start.height + dy), max(minH, maxAvailH))
            let w = h * ratio
            return CGRect(x: midX - w / 2, y: anchorY, width: w, height: h)

        case .move:
            return start
        }
    }

    // MARK: Bottom controls panel

    private var bottomControls: some View {
        VStack(spacing: 10) {
            if mode == .draw {
                drawControls
            } else {
                cropControls
            }
            modeSwitcher
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 12)
        .background(ADI.bgSide, ignoresSafeAreaEdges: .bottom)
        .overlay(alignment: .top) { Hairline() }
    }

    private var drawControls: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                HStack(spacing: 4) {
                    ForEach(ImageAnnotation.Tool.allCases, id: \.self) { tool in
                        let active = selectedTool == tool
                        Button {
                            selectedTool = tool
                            selectionHaptic()
                        } label: {
                            LucideIcon(icon: tool.icon, size: .md, label: tool.label)
                                .foregroundStyle(active ? ADI.ink : ADI.ink2)
                                .frame(width: 38, height: 34)
                                .background(
                                    active ? ADI.bgActive : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .stroke(active ? ADI.lineStrong : Color.clear, lineWidth: 1)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }

                Spacer(minLength: 8)

                // Three stroke-width presets with proportional dot indicators.
                HStack(spacing: 4) {
                    ForEach(0 ..< 3, id: \.self) { idx in
                        let active = strokeSizeIndex == idx
                        let dotDiameter: CGFloat = idx == 0 ? 5 : (idx == 1 ? 8 : 12)
                        Button {
                            strokeSizeIndex = idx
                            selectionHaptic()
                        } label: {
                            Circle()
                                .fill(active ? ADI.ink : ADI.ink3)
                                .frame(width: dotDiameter, height: dotDiameter)
                                .frame(width: 28, height: 28)
                                .background(
                                    active ? ADI.bgActive : Color.clear,
                                    in: Circle()
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(idx == 0 ? "Thin stroke" : (idx == 1 ? "Medium stroke" : "Thick stroke"))
                    }
                }
            }

            HStack(spacing: 14) {
                ForEach(Self.palette, id: \.hex) { swatch in
                    let selected = selectedColorHex == swatch.hex
                    Button {
                        selectedColorHex = swatch.hex
                        selectionHaptic()
                    } label: {
                        Circle()
                            .fill(Color(hex: swatch.hex))
                            .frame(width: 24, height: 24)
                            .overlay(
                                Circle()
                                    .stroke(
                                        swatch.hex == 0x111111 ? Color.white.opacity(0.35) : Color.clear,
                                        lineWidth: 1
                                    )
                            )
                            .padding(3)
                            .overlay(
                                Circle()
                                    .stroke(selected ? Color.white : Color.clear, lineWidth: 2)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(swatch.name)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    private var cropControls: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                Button {
                    rotateImage(clockwise: false)
                } label: {
                    HStack(spacing: 5) {
                        LucideIcon(icon: .rotateCcw, size: .md)
                        Text("Rotate")
                    }
                    .font(ADI.sans(13, .medium))
                    .foregroundStyle(ADI.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .stroke(ADI.line, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)

                Button {
                    rotateImage(clockwise: true)
                } label: {
                    LucideIcon(icon: .rotateCw, size: .md, label: "Rotate clockwise")
                        .foregroundStyle(ADI.ink)
                        .frame(width: 34, height: 30)
                        .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(ADI.line, lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)

                Spacer(minLength: 0)

                let dims = croppedPixelDimensions
                Text("\(dims.w) × \(dims.h)")
                    .font(ADI.mono(12))
                    .foregroundStyle(ADI.ink3)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(CropAspectPreset.allCases) { preset in
                        let active = selectedAspect == preset
                        Button {
                            applyAspectPreset(preset)
                        } label: {
                            Text(preset.rawValue)
                                .font(ADI.sans(12.5, active ? .semibold : .regular))
                                .foregroundStyle(active ? ADI.ink : ADI.ink2)
                                .lineLimit(1)
                                .fixedSize()
                                .padding(.horizontal, 11)
                                .padding(.vertical, 6)
                                .background(
                                    active ? ADI.bgActive : ADI.bgRaise,
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule()
                                        .stroke(active ? ADI.lineStrong : ADI.line, lineWidth: 1)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var modeSwitcher: some View {
        HStack(spacing: 4) {
            modeButton(.draw, icon: .pencil, title: "Draw")
            modeButton(.crop, icon: .crop, title: "Crop")
        }
        .padding(3)
        .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(ADI.lineStrong, lineWidth: 1)
        )
    }

    private func modeButton(_ target: EditorMode, icon: Lucide, title: String) -> some View {
        let active = mode == target
        return Button {
            mode = target
            selectionHaptic()
        } label: {
            HStack(spacing: 6) {
                LucideIcon(icon: icon, size: .sm)
                Text(title)
            }
            .font(ADI.sans(13.5, active ? .semibold : .regular))
            .foregroundStyle(active ? ADI.ink : ADI.ink2)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 7)
            .background(
                active ? ADI.bgActive : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
        }
        .buttonStyle(.plain)
    }

    // MARK: Actions

    private func rotateImage(clockwise: Bool) {
        pushUndo(state)
        if clockwise {
            state.rotationTurns = (state.normalizedTurns + 1) % 4
            state.cropRect = ImageEditGeometry.rotateCropCW(state.cropRect)
        } else {
            state.rotationTurns = (state.normalizedTurns + 3) % 4
            state.cropRect = ImageEditGeometry.rotateCropCCW(state.cropRect)
        }
        selectedAspect = .free
        rebuildDisplayImages()
        lightHaptic()
    }

    private func applyAspectPreset(_ preset: CropAspectPreset) {
        selectedAspect = preset
        let nextCrop = preset.centeredCropRect(for: rotatedSize)
        if preset != .free, nextCrop != state.cropRect {
            pushUndo(state)
            state.cropRect = nextCrop
            rebuildDrawBaseImage()
        }
        selectionHaptic()
    }

    private func pushUndo(_ snapshot: ImageEditState) {
        undoStack.append(snapshot)
        if undoStack.count > 40 {
            undoStack.removeFirst(undoStack.count - 40)
        }
        redoStack.removeAll()
    }

    private func performUndo() {
        guard let previous = undoStack.popLast() else { return }
        redoStack.append(state)
        state = previous
        rebuildDisplayImages()
        lightHaptic()
    }

    private func performRedo() {
        guard let next = redoStack.popLast() else { return }
        undoStack.append(state)
        state = next
        rebuildDisplayImages()
        lightHaptic()
    }

    private func rebuildDisplayImages() {
        rebuildCropBaseImage()
        rebuildDrawBaseImage()
    }

    private func rebuildCropBaseImage() {
        cropBaseImage = ImageEditRenderer.render(
            original: uprightOriginal,
            turns: state.normalizedTurns,
            cropRect: CGRect(x: 0, y: 0, width: 1, height: 1),
            annotations: [],
            maxSide: 1600
        )
    }

    private func rebuildDrawBaseImage() {
        drawBaseImage = ImageEditRenderer.render(
            original: uprightOriginal,
            turns: state.normalizedTurns,
            cropRect: state.cropRect,
            annotations: [],
            maxSide: 1600
        )
    }

    private func commitAndSave() {
        guard !saving else { return }
        saving = true
        let snapshot = state
        let source = uprightOriginal
        Task {
            let rendered = await Task.detached(priority: .userInitiated) {
                ImageEditRenderer.renderFinal(original: source, state: snapshot, maxSide: 2048)
            }.value
            saving = false
            if let rendered {
                lightHaptic()
                onSave(snapshot, rendered.image, rendered.jpegData)
            } else {
                onCancel()
            }
        }
    }

    @ViewBuilder
    private func platformImageView(_ image: ChatPlatformImage) -> some View {
        #if os(iOS)
        Image(uiImage: image)
            .resizable()
            .scaledToFit()
        #else
        Image(nsImage: image)
            .resizable()
            .scaledToFit()
        #endif
    }

    private func lightHaptic() {
        #if os(iOS)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }

    private func selectionHaptic() {
        #if os(iOS)
        UISelectionFeedbackGenerator().selectionChanged()
        #endif
    }
}

// MARK: - Crop overlay

private struct CropOverlayView: View {
    let fullFrame: CGRect
    let cropRect: CGRect
    let dragging: Bool

    var body: some View {
        Canvas { context, size in
            // Dim everything outside the crop rectangle using even-odd fill.
            var mask = Path()
            mask.addRect(CGRect(origin: .zero, size: size))
            mask.addRect(cropRect)
            context.fill(mask, with: .color(Color.black.opacity(dragging ? 0.55 : 0.65)), style: FillStyle(eoFill: true))

            // Rule-of-thirds interior guides.
            var grid = Path()
            for step in 1 ... 2 {
                let f = CGFloat(step) / 3
                let gx = cropRect.minX + cropRect.width * f
                grid.move(to: CGPoint(x: gx, y: cropRect.minY))
                grid.addLine(to: CGPoint(x: gx, y: cropRect.maxY))
                let gy = cropRect.minY + cropRect.height * f
                grid.move(to: CGPoint(x: cropRect.minX, y: gy))
                grid.addLine(to: CGPoint(x: cropRect.maxX, y: gy))
            }
            context.stroke(grid, with: .color(Color.white.opacity(dragging ? 0.55 : 0.28)), lineWidth: 0.75)

            // Crisp 1pt border.
            context.stroke(Path(cropRect), with: .color(Color.white.opacity(0.92)), lineWidth: 1)

            // Corner L-brackets and edge midpoint handles.
            let arm = min(22, min(cropRect.width, cropRect.height) * 0.28)
            var corners = Path()
            // Top-left
            corners.move(to: CGPoint(x: cropRect.minX, y: cropRect.minY + arm))
            corners.addLine(to: CGPoint(x: cropRect.minX, y: cropRect.minY))
            corners.addLine(to: CGPoint(x: cropRect.minX + arm, y: cropRect.minY))
            // Top-right
            corners.move(to: CGPoint(x: cropRect.maxX - arm, y: cropRect.minY))
            corners.addLine(to: CGPoint(x: cropRect.maxX, y: cropRect.minY))
            corners.addLine(to: CGPoint(x: cropRect.maxX, y: cropRect.minY + arm))
            // Bottom-left
            corners.move(to: CGPoint(x: cropRect.minX, y: cropRect.maxY - arm))
            corners.addLine(to: CGPoint(x: cropRect.minX, y: cropRect.maxY))
            corners.addLine(to: CGPoint(x: cropRect.minX + arm, y: cropRect.maxY))
            // Bottom-right
            corners.move(to: CGPoint(x: cropRect.maxX - arm, y: cropRect.maxY))
            corners.addLine(to: CGPoint(x: cropRect.maxX, y: cropRect.maxY))
            corners.addLine(to: CGPoint(x: cropRect.maxX, y: cropRect.maxY - arm))

            let edgeBar = min(20, min(cropRect.width, cropRect.height) * 0.22)
            if edgeBar > 6 {
                // Top & bottom midpoint bars
                corners.move(to: CGPoint(x: cropRect.midX - edgeBar / 2, y: cropRect.minY))
                corners.addLine(to: CGPoint(x: cropRect.midX + edgeBar / 2, y: cropRect.minY))
                corners.move(to: CGPoint(x: cropRect.midX - edgeBar / 2, y: cropRect.maxY))
                corners.addLine(to: CGPoint(x: cropRect.midX + edgeBar / 2, y: cropRect.maxY))
                // Left & right midpoint bars
                corners.move(to: CGPoint(x: cropRect.minX, y: cropRect.midY - edgeBar / 2))
                corners.addLine(to: CGPoint(x: cropRect.minX, y: cropRect.midY + edgeBar / 2))
                corners.move(to: CGPoint(x: cropRect.maxX, y: cropRect.midY - edgeBar / 2))
                corners.addLine(to: CGPoint(x: cropRect.maxX, y: cropRect.midY + edgeBar / 2))
            }

            context.stroke(
                corners,
                with: .color(.white),
                style: StrokeStyle(lineWidth: 3.2, lineCap: .round, lineJoin: .round)
            )
        }
    }
}
