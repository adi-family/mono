import SwiftUI

/// Native renderer and cache for ADI dashboard app icons (colored SVGs from `/api/dashboards/<id>/icon`,
/// inline `data:image/svg+xml` manifests, raster PNG/WebP/ICO images, and Lucide / initials fallbacks).
enum AppIconContent: Sendable {
    case raster(AppPlatformImage)
    case svg(AppSvgGraphic)
    case missing
}

#if os(iOS)
typealias AppPlatformImage = UIImage
#else
typealias AppPlatformImage = NSImage
#endif

@MainActor
final class AppIconCache {
    static let shared = AppIconCache()
    private var cache: [String: AppIconContent] = [:]

    func cached(node: String, appID: String) -> AppIconContent? {
        cache["\(node)::\(appID)"]
    }

    func load(node: String, app: NodeDashboard) async -> AppIconContent {
        let key = "\(node)::\(app.id)"
        if let hit = cache[key] { return hit }

        // 1. Inline SVG data URL in `app.icon` (e.g. `data:image/svg+xml;utf8,...`).
        if let inline = app.icon, let svgText = Self.decodeSvgDataURL(inline),
           let parsed = AppSvgGraphic.parse(svgText)
        {
            let content = AppIconContent.svg(parsed)
            cache[key] = content
            return content
        }

        // 2. Fetch `/api/dashboards/<id>/icon` from the owning node over the mesh.
        let encoded = app.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? app.id
        let path = "/api/dashboards/\(encoded)/icon"
        guard let data = try? await NodeAPI(node: node).fetchData(path), !data.isEmpty else {
            return .missing
        }
        if let content = Self.decode(data) {
            cache[key] = content
            return content
        }
        cache[key] = .missing
        return .missing
    }

    private static func decode(_ data: Data) -> AppIconContent? {
        // Check for SVG XML first (ImageIO does not decode SVG directly on iOS).
        if let text = String(data: data, encoding: .utf8),
           text.contains("<svg"),
           let parsed = AppSvgGraphic.parse(text)
        {
            return .svg(parsed)
        }
        if let img = AppPlatformImage(data: data) {
            return .raster(img)
        }
        return nil
    }

    static func decodeSvgDataURL(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("data:image/svg+xml") else { return nil }
        guard let comma = trimmed.firstIndex(of: ",") else { return nil }
        let header = trimmed[..<comma].lowercased()
        let payload = String(trimmed[trimmed.index(after: comma)...])
        if header.contains(";base64") {
            guard let data = Data(base64Encoded: payload) else { return nil }
            return String(data: data, encoding: .utf8)
        }
        return payload.removingPercentEncoding ?? payload
    }
}

/// Pure-Swift vector graphic parsed from an app's `<svg>` icon, drawn in a SwiftUI `Canvas`
/// at full Retina sharpness with zero WebView overhead.
struct AppSvgGraphic: Sendable {
    struct Element: Sendable {
        let path: Path
        let fill: Color?
        let stroke: Color?
        let lineWidth: CGFloat
    }

    let viewBox: CGRect
    let elements: [Element]

    private struct StyleState {
        var fill: Color?
        var stroke: Color?
        var lineWidth: CGFloat
        var transform: CGAffineTransform
    }

    private static let tagRegex = try! NSRegularExpression(
        pattern: "<(/?)(svg|g|path|rect|circle|ellipse|line|polyline|polygon)\\b([^>]*?)(/?)>",
        options: [.caseInsensitive, .dotMatchesLineSeparators]
    )
    private static let attrRegex = try! NSRegularExpression(
        pattern: "([\\w-]+)\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')"
    )

    static func parse(_ svg: String) -> AppSvgGraphic? {
        let whole = NSRange(svg.startIndex..., in: svg)
        var viewBox = CGRect(x: 0, y: 0, width: 64, height: 64)
        var stack: [StyleState] = [
            StyleState(fill: nil, stroke: nil, lineWidth: 1.75, transform: .identity)
        ]
        var elements: [Element] = []

        for match in tagRegex.matches(in: svg, range: whole) {
            let isClose = !String(svg[Range(match.range(at: 1), in: svg)!]).isEmpty
            let name = String(svg[Range(match.range(at: 2), in: svg)!]).lowercased()
            let rawAttrs = String(svg[Range(match.range(at: 3), in: svg)!])
            let selfClosing = !String(svg[Range(match.range(at: 4), in: svg)!]).isEmpty

            if isClose {
                if name == "g", stack.count > 1 { stack.removeLast() }
                continue
            }

            let attrs = parseAttrs(rawAttrs)
            if name == "svg" {
                if let vb = attrs["viewbox"] {
                    let nums = PathData.numbers(in: vb)
                    if nums.count == 4, nums[2] > 0, nums[3] > 0 {
                        viewBox = CGRect(x: nums[0], y: nums[1], width: nums[2], height: nums[3])
                    }
                } else if let w = attrs["width"].flatMap(Double.init),
                          let h = attrs["height"].flatMap(Double.init), w > 0, h > 0
                {
                    viewBox = CGRect(x: 0, y: 0, width: w, height: h)
                }
                continue
            }

            let parent = stack.last ?? StyleState(fill: nil, stroke: nil, lineWidth: 1.75, transform: .identity)
            let nextState = applyStyle(attrs, to: parent)

            if name == "g" {
                if !selfClosing { stack.append(nextState) }
                continue
            }

            func num(_ key: String, _ fallback: CGFloat = 0) -> CGFloat {
                attrs[key].flatMap(Double.init).map { CGFloat($0) } ?? fallback
            }

            var path = Path()
            switch name {
            case "path":
                if let d = attrs["d"] { PathData(d).append(to: &path) }
            case "rect":
                let w = num("width"), h = num("height")
                guard w > 0, h > 0 else { continue }
                let r = CGRect(x: num("x"), y: num("y"), width: w, height: h)
                let rx = num("rx", num("ry"))
                let ry = num("ry", rx)
                if rx > 0 || ry > 0 {
                    path.addRoundedRect(in: r, cornerSize: CGSize(width: min(rx, w / 2), height: min(ry, h / 2)))
                } else {
                    path.addRect(r)
                }
            case "circle":
                let r = num("r")
                guard r > 0 else { continue }
                path.addEllipse(in: CGRect(x: num("cx") - r, y: num("cy") - r, width: 2 * r, height: 2 * r))
            case "ellipse":
                let rx = num("rx"), ry = num("ry")
                guard rx > 0, ry > 0 else { continue }
                path.addEllipse(in: CGRect(x: num("cx") - rx, y: num("cy") - ry, width: 2 * rx, height: 2 * ry))
            case "line":
                path.move(to: CGPoint(x: num("x1"), y: num("y1")))
                path.addLine(to: CGPoint(x: num("x2"), y: num("y2")))
            case "polyline", "polygon":
                let pts = PathData.numbers(in: attrs["points"] ?? "")
                var first = true
                for i in stride(from: 0, to: pts.count - 1, by: 2) {
                    let pt = CGPoint(x: pts[i], y: pts[i + 1])
                    if first { path.move(to: pt); first = false } else { path.addLine(to: pt) }
                }
                if name == "polygon" { path.closeSubpath() }
            default:
                continue
            }

            guard !path.isEmpty else { continue }
            let transformed = path.applying(nextState.transform)
            let scaleFactor = hypot(nextState.transform.a, nextState.transform.c)
            let effectiveLineWidth = nextState.lineWidth * (scaleFactor > 0 ? scaleFactor : 1)
            elements.append(Element(
                path: transformed,
                fill: nextState.fill,
                stroke: nextState.stroke,
                lineWidth: effectiveLineWidth
            ))
        }

        return elements.isEmpty ? nil : AppSvgGraphic(viewBox: viewBox, elements: elements)
    }

    private static func parseAttrs(_ raw: String) -> [String: String] {
        var out: [String: String] = [:]
        let range = NSRange(raw.startIndex..., in: raw)
        for m in attrRegex.matches(in: raw, range: range) {
            let key = String(raw[Range(m.range(at: 1), in: raw)!]).lowercased()
            let valueRange = m.range(at: 2).location != NSNotFound ? m.range(at: 2) : m.range(at: 3)
            if let r = Range(valueRange, in: raw) {
                out[key] = String(raw[r])
            }
        }
        return out
    }

    private static func applyStyle(_ attrs: [String: String], to parent: StyleState) -> StyleState {
        var state = parent
        if let rawFill = attrs["fill"] {
            state.fill = parseColor(rawFill)
        }
        if let rawStroke = attrs["stroke"] {
            state.stroke = parseColor(rawStroke)
        }
        if let rawWidth = attrs["stroke-width"], let w = Double(rawWidth) {
            state.lineWidth = CGFloat(w)
        }
        if let rawTransform = attrs["transform"] {
            state.transform = parseTransform(rawTransform).concatenating(parent.transform)
        }
        return state
    }

    private static func parseTransform(_ text: String) -> CGAffineTransform {
        var t = CGAffineTransform.identity
        let opRegex = try! NSRegularExpression(pattern: "(translate|scale)\\(([^)]*)\\)")
        let range = NSRange(text.startIndex..., in: text)
        for m in opRegex.matches(in: text, range: range) {
            let op = String(text[Range(m.range(at: 1), in: text)!])
            let nums = PathData.numbers(in: String(text[Range(m.range(at: 2), in: text)!]))
            if op == "translate", !nums.isEmpty {
                let tx = nums[0]
                let ty = nums.count > 1 ? nums[1] : 0
                t = t.translatedBy(x: tx, y: ty)
            } else if op == "scale", !nums.isEmpty {
                let sx = nums[0]
                let sy = nums.count > 1 ? nums[1] : sx
                t = t.scaledBy(x: sx, y: sy)
            }
        }
        return t
    }

    private static func parseColor(_ raw: String) -> Color? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s.isEmpty || s == "none" || s == "transparent" { return nil }
        if s == "white" { return .white }
        if s == "black" { return .black }
        if s == "currentcolor" { return ADI.ink }
        guard s.hasPrefix("#") else { return nil }
        let hex = String(s.dropFirst())
        if hex.count == 3 {
            let chars = Array(hex)
            let expanded = "\(chars[0])\(chars[0])\(chars[1])\(chars[1])\(chars[2])\(chars[2])"
            if let v = UInt32(expanded, radix: 16) { return Color(hex: v) }
        } else if hex.count == 6, let v = UInt32(hex, radix: 16) {
            return Color(hex: v)
        }
        return nil
    }
}

private struct AppSvgCanvas: View {
    let graphic: AppSvgGraphic

    var body: some View {
        Canvas { context, size in
            let vb = graphic.viewBox
            let sx = size.width / max(vb.width, 1)
            let sy = size.height / max(vb.height, 1)
            let scale = min(sx, sy)
            let tx = (size.width - vb.width * scale) / 2 - vb.minX * scale
            let ty = (size.height - vb.height * scale) / 2 - vb.minY * scale
            let xform = CGAffineTransform(translationX: tx, y: ty).scaledBy(x: scale, y: scale)

            for el in graphic.elements {
                let scaled = el.path.applying(xform)
                if let fill = el.fill {
                    context.fill(scaled, with: .color(fill))
                }
                if let stroke = el.stroke {
                    context.stroke(
                        scaled,
                        with: .color(stroke),
                        style: StrokeStyle(
                            lineWidth: max(0.75, el.lineWidth * scale),
                            lineCap: .round,
                            lineJoin: .round
                        )
                    )
                }
            }
        }
    }
}

/// Renders one app's icon: fetched colored SVG / raster icon from `/api/dashboards/<id>/icon`,
/// else manifest Lucide glyph, else stock glyph, else 2-letter initials.
struct AppIconGraphicView: View {
    let node: String
    let app: NodeDashboard
    var compact: Bool = false

    @State private var loaded: AppIconContent?

    private var iconSize: CGFloat { compact ? 20 : 56 }
    private var radius: CGFloat { compact ? 5 : 14 }

    var body: some View {
        Group {
            switch loaded {
            case let .raster(img):
                Group {
                    #if os(iOS)
                    Image(uiImage: img).resizable().scaledToFill()
                    #else
                    Image(nsImage: img).resizable().scaledToFill()
                    #endif
                }
            case let .svg(graphic):
                AppSvgCanvas(graphic: graphic)
            case .missing, nil:
                ZStack {
                    RoundedRectangle(cornerRadius: radius, style: .continuous)
                        .fill(ADI.bgRaise)
                    if let lucide {
                        LucideIcon(icon: lucide, size: compact ? .sm : .xl)
                            .foregroundStyle(ADI.ink)
                    } else {
                        Text(initials)
                            .font(compact ? ADI.sans(9, .semibold) : ADI.sans(17, .semibold))
                            .foregroundStyle(ADI.ink)
                    }
                }
            }
        }
        .frame(width: iconSize, height: iconSize)
        .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .stroke(ADI.line, lineWidth: compact ? 0.5 : 1)
        )
        .task(id: "\(node)::\(app.id)::\(app.icon ?? "")") {
            if let hit = AppIconCache.shared.cached(node: node, appID: app.id) {
                loaded = hit
                return
            }
            loaded = await AppIconCache.shared.load(node: node, app: app)
        }
    }

    private var lucide: Lucide? {
        if let raw = app.icon, !raw.lowercased().hasPrefix("data:"),
           let named = Lucide(rawValue: raw)
        {
            return named
        }
        return Self.stock[app.id]
    }

    private static let stock: [String: Lucide] = [
        "adin": .bot, "agent-board": .messageSquare, "ask-the-founder": .messageCircleQuestion,
        "automate-this": .zap, "company-handbook": .bookOpen, "debt-ledger": .wallet,
        "defence-security-operation": .shieldCheck, "design-system": .blocks, "jev-lab": .flaskConical,
        "llm-gateway": .activity, "pulse": .heartPulse, "recorder": .video, "vite-starter": .braces,
    ]

    private var initials: String {
        let words = app.name.split(whereSeparator: \.isWhitespace)
        let letters = words.count > 1
            ? "\(words.first?.first.map(String.init) ?? "")\(words.last?.first.map(String.init) ?? "")"
            : String(app.name.prefix(2))
        return letters.uppercased()
    }
}
