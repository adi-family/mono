import SwiftUI
import WebKit

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// An inline interactive HTML snippet parsed from a fenced `adi-ui` / `adi-snippet` block or
/// `ADI_SNIPPET:{...}` tool stdout sentinel.
struct InlineSnippet: Equatable, Hashable, Sendable {
    let title: String?
    let html: String
    let dataJSON: String?

    static func parseFenced(language: String, meta: String, body: String) -> InlineSnippet? {
        let lang = language.trimmingCharacters(in: .whitespaces).lowercased()
        guard lang == "adi-ui" || lang == "adi-snippet" else { return nil }
        let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let title = parseTitleAttr(meta)
        if lang == "adi-snippet", trimmed.hasPrefix("{"),
           let parsed = parseJSONPayload(trimmed, fallbackTitle: title)
        {
            return parsed
        }
        return InlineSnippet(title: title, html: trimmed, dataJSON: nil)
    }

    /// Extract fenced `adi-ui` / `adi-snippet` blocks and single-line `ADI_SNIPPET:{...}` lines
    /// from tool outputs.
    static func extractFromOutput(_ output: String) -> [InlineSnippet] {
        guard !output.isEmpty else { return [] }
        var result: [InlineSnippet] = []

        // 1. Fenced blocks.
        let lines = output.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var i = 0
        var remaining: [String] = []
        while i < lines.count {
            let trimmed = lines[i].trimmingCharacters(in: .whitespaces)
            if let match = openingFence(trimmed) {
                var body: [String] = []
                i += 1
                while i < lines.count {
                    let cand = lines[i].trimmingCharacters(in: .whitespaces)
                    if cand.hasPrefix(match.marker), cand.allSatisfy({ $0 == match.marker.first }) {
                        break
                    }
                    body.append(lines[i])
                    i += 1
                }
                i += 1
                if let snippet = parseFenced(language: match.lang, meta: match.meta, body: body.joined(separator: "\n")) {
                    result.append(snippet)
                }
                continue
            }
            remaining.append(lines[i])
            i += 1
        }

        // 2. Single-line `ADI_SNIPPET:{...}` sentinels.
        for line in remaining {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix("ADI_SNIPPET:") else { continue }
            let payload = String(trimmed.dropFirst("ADI_SNIPPET:".count)).trimmingCharacters(in: .whitespaces)
            if let snippet = parseJSONPayload(payload, fallbackTitle: nil) {
                result.append(snippet)
            }
        }
        return result
    }

    private static func openingFence(_ line: String) -> (marker: String, lang: String, meta: String)? {
        for marker in ["```", "~~~"] where line.hasPrefix(marker) {
            let run = String(line.prefix { $0 == marker.first })
            let rest = String(line.dropFirst(run.count)).trimmingCharacters(in: .whitespaces)
            let parts = rest.split(maxSplits: 1, whereSeparator: \.isWhitespace)
            guard let first = parts.first else { return nil }
            let lang = first.lowercased()
            guard lang == "adi-ui" || lang == "adi-snippet" else { return nil }
            let meta = parts.count > 1 ? String(parts[1]) : ""
            return (run, lang, meta)
        }
        return nil
    }

    private static func parseTitleAttr(_ info: String) -> String? {
        let pattern = #"\btitle=(?:"([^"]+)"|'([^']+)'|([^\s]+))"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else {
            return nil
        }
        let ns = info as NSString
        guard let match = regex.firstMatch(in: info, range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        for group in 1...3 where match.range(at: group).location != NSNotFound {
            let val = ns.substring(with: match.range(at: group)).trimmingCharacters(in: .whitespaces)
            if !val.isEmpty { return val }
        }
        return nil
    }

    private static func parseJSONPayload(_ raw: String, fallbackTitle: String?) -> InlineSnippet? {
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let html = obj["html"] as? String,
              !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        let title = (obj["title"] as? String).flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 }
            ?? fallbackTitle
        var dataJSON: String?
        if let payload = obj["data"], JSONSerialization.isValidJSONObject(payload),
           let encoded = try? JSONSerialization.data(withJSONObject: payload),
           let str = String(data: encoded, encoding: .utf8)
        {
            dataJSON = str
        }
        return InlineSnippet(title: title, html: html, dataJSON: dataJSON)
    }

    /// Build a self-contained dark-themed HTML document with strict no-network CSP and the
    /// `window.adiSnippet` interactive bridge.
    func renderedDocument() -> String {
        let csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;"
        let initialData = dataJSON ?? "null"
        let injected = """
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <meta http-equiv="Content-Security-Policy" content="\(csp)" />
        <style id="__adi-snippet-base">
        :root {
          color-scheme: dark;
          --bg: #161616;
          --bg-side: #101010;
          --bg-hover: #1B1B1B;
          --bg-raise: #1E1E1E;
          --bg-active: #232323;
          --line: rgba(255,255,255,0.07);
          --line-strong: rgba(255,255,255,0.13);
          --ink: #ECEAE6;
          --ink-2: #A9A6A0;
          --ink-3: #6F6C67;
          --code: #D6D3CD;
          --accent: #E8532A;
          --accent-hover: #F05F35;
          --on-accent: #FFFFFF;
          --ok: #4CB77A;
          --warn: #E0A84B;
          --err: #E25C5C;
          --color-background-primary: #161616;
          --color-background-secondary: #1E1E1E;
          --color-background-tertiary: #232323;
          --color-text-primary: #ECEAE6;
          --color-text-secondary: #A9A6A0;
          --color-text-tertiary: #6F6C67;
          --color-text-success: #4CB77A;
          --color-text-danger: #E25C5C;
          --color-border-primary: rgba(255,255,255,0.10);
          --color-accent: #E8532A;
        }
        *, *::before, *::after { box-sizing: border-box; }
        html, body {
          margin: 0;
          padding: 0;
          background: transparent;
          color: var(--ink);
          font-family: -apple-system, BlinkMacSystemFont, "Geist", system-ui, sans-serif;
          font-size: 14px;
          line-height: 1.5;
          -webkit-font-smoothing: antialiased;
        }
        body { padding: 12px; }
        a { color: var(--ink); text-decoration: underline; }
        code, pre {
          font-family: ui-monospace, "Geist Mono", Menlo, monospace;
          font-size: 12.5px;
          color: var(--code);
        }
        button, input, select, textarea {
          font: inherit;
          color: var(--ink);
          background: var(--bg-raise);
          border: 1px solid var(--line-strong);
          border-radius: 6px;
          padding: 7px 11px;
        }
        button {
          cursor: pointer;
          background: rgba(255,255,255,0.08);
          font-weight: 500;
        }
        button:hover { background: rgba(255,255,255,0.12); }
        button[type="submit"], button.primary {
          background: var(--accent);
          border-color: var(--accent);
          color: var(--on-accent);
        }
        button:disabled, input:disabled, select:disabled, textarea:disabled { opacity: 0.55; }
        table { width: 100%; border-collapse: collapse; }
        th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--line); }
        th { font-size: 12px; font-weight: 500; color: var(--ink-3); border-bottom-color: var(--line-strong); }
        .adi-receipt {
          margin-top: 8px; padding: 6px 10px; border-radius: 6px;
          border: 1px solid var(--line); background: var(--bg-side);
          display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px;
        }
        .adi-receipt-badge { color: var(--ok); font-weight: 600; margin-right: 6px; }
        .adi-receipt-text { color: var(--ink-2); }
        .adi-inline-status { margin-top: 4px; font-size: 12px; color: var(--ink-2); }
        .adi-inline-status[data-state="ok"] { color: var(--ok); }
        .adi-inline-status[data-state="error"] { color: var(--err); }
        </style>
        <script>(function(){
        if (window.adiSnippet) return;
        const curData = \(initialData);
        const dataListeners = [];
        const themeListeners = [];
        function emit(msg) {
          try {
            if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.adiSnippet) {
              window.webkit.messageHandlers.adiSnippet.postMessage(msg);
            }
          } catch (_) {}
        }
        function reportSize() {
          const h = Math.ceil(Math.max(document.body ? document.body.scrollHeight : 0, 44));
          emit({ type: "resize", height: h });
        }
        function serializeForm(form, submitter) {
          const out = {};
          if (!form || !(form instanceof HTMLFormElement)) return out;
          const fd = new FormData(form);
          if (submitter && submitter.name && !fd.has(submitter.name)) fd.append(submitter.name, submitter.value || "");
          for (const [k, v] of fd.entries()) {
            const s = typeof v === "string" ? v : (v && v.name) || "";
            if (Object.prototype.hasOwnProperty.call(out, k)) {
              out[k] = Array.isArray(out[k]) ? out[k].concat(s) : [out[k], s];
            } else {
              out[k] = s;
            }
          }
          return out;
        }
        function formatMessage(values, opts) {
          opts = opts || {};
          if (typeof values === "string") return values.trim();
          if (!values || typeof values !== "object") return "";
          const str = v => Array.isArray(v) ? v.map(String).join(", ") : (v == null ? "" : String(v));
          if (opts.template && String(opts.template).trim()) {
            return String(opts.template).replace(/\\{([a-zA-Z0-9_.-]+)\\}/g, (_, k) =>
              Object.prototype.hasOwnProperty.call(values, k) ? str(values[k]) : ""
            ).trim();
          }
          const entries = Object.entries(values).map(([k, v]) => [k, str(v).trim()]).filter(([, v]) => v.length > 0);
          if (!entries.length) return "";
          if (!opts.title && entries.length === 1 && (entries[0][0] === "message" || entries[0][0] === "prompt")) return entries[0][1];
          const lines = entries.map(([k, v]) => "- " + k + ": " + v);
          return opts.title && String(opts.title).trim() ? String(opts.title).trim() + ":\\n" + lines.join("\\n") : lines.join("\\n");
        }
        const api = {
          get data() { return curData; },
          get theme() { return "dark"; },
          onData(fn) { dataListeners.push(fn); if (curData !== null) { try { fn(curData, null); } catch (_) {} } },
          onTheme(fn) { themeListeners.push(fn); try { fn("dark"); } catch (_) {} },
          sendMessage(text) { emit({ type: "message", text: String(text) }); return Promise.resolve({ ok: true }); },
          updateModelContext(text) { emit({ type: "context", text: String(text || "") }); return Promise.resolve({ ok: true }); },
          openLink(url) { emit({ type: "link", url: String(url) }); return Promise.resolve({ ok: true }); },
          serializeForm,
          formatMessage,
          reportSize
        };
        window.adiSnippet = api;
        document.addEventListener("submit", (ev) => {
          const form = ev.target;
          if (!(form instanceof HTMLFormElement)) return;
          if (form.dataset && form.dataset.adiChat === "false") return;
          const optedIn = form.hasAttribute("data-adi-chat") || form.hasAttribute("data-adi-context") || form.hasAttribute("data-adi-prompt") || form.hasAttribute("data-adi-template");
          if (!optedIn && ev.defaultPrevented) return;
          ev.preventDefault();
          const submitter = ev.submitter instanceof HTMLElement ? ev.submitter : null;
          const template = (submitter && submitter.dataset && (submitter.dataset.adiPrompt || submitter.dataset.adiTemplate)) || (form.dataset && (form.dataset.adiPrompt || form.dataset.adiTemplate)) || undefined;
          const title = (submitter && submitter.dataset && submitter.dataset.adiTitle) || (form.dataset && form.dataset.adiTitle) || undefined;
          const text = formatMessage(serializeForm(form, submitter), { template, title });
          if (!text) return;
          api.sendMessage(text);
          let bar = form.querySelector(":scope > .adi-receipt");
          if (!bar) { bar = document.createElement("div"); bar.className = "adi-receipt"; form.appendChild(bar); }
          bar.innerHTML = '<div><span class="adi-receipt-badge">✓ Sent</span><span class="adi-receipt-text"></span></div>';
          bar.querySelector(".adi-receipt-text").textContent = text.replace(/\\s+/g, " ").slice(0, 120);
          setTimeout(reportSize, 0);
        });
        document.addEventListener("change", (ev) => {
          const el = ev.target;
          if (!(el instanceof HTMLElement)) return;
          const tpl = el.getAttribute("data-adi-chat-on-change");
          if (tpl === null) return;
          const rawVal = "value" in el ? String(el.value || "") : "";
          if (!rawVal.trim()) return;
          const name = el.getAttribute("name") || el.id || "selection";
          const text = tpl.trim() ? formatMessage({ [name]: rawVal, value: rawVal, name }, { template: tpl }) : formatMessage({ [name]: rawVal });
          if (text) api.sendMessage(text);
        });
        document.addEventListener("click", (ev) => {
          const target = ev.target instanceof Element ? ev.target.closest("[data-adi-send],[data-adi-chat],[data-adi-context]") : null;
          if (!target || target.tagName === "FORM") return;
          const sendAttr = target.getAttribute("data-adi-send");
          const chatAttr = target.getAttribute("data-adi-chat");
          const ctxAttr = target.getAttribute("data-adi-context");
          const tpl = sendAttr !== null ? sendAttr : (chatAttr !== null ? chatAttr : ctxAttr) || "";
          if (!tpl.trim()) return;
          ev.preventDefault();
          const form = target.closest("form");
          const values = Object.assign({}, form ? serializeForm(form) : {}, target.dataset || {});
          const text = formatMessage(values, { template: tpl });
          if (!text) return;
          api.sendMessage(text);
          const orig = target.textContent;
          target.textContent = "✓ Sent";
          setTimeout(() => { target.textContent = orig; }, 1800);
        });
        function startObserve() {
          if (typeof ResizeObserver === "function" && document.body) {
            new ResizeObserver(reportSize).observe(document.body);
          }
          reportSize();
          setTimeout(reportSize, 120);
        }
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startObserve, { once: true });
        else startObserve();
        window.addEventListener("load", reportSize, { once: true });
        })();</script>
        """

        let trimmed = html.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().contains("<html") {
            if let range = trimmed.range(of: "<head>", options: .caseInsensitive) {
                var doc = trimmed
                doc.insert(contentsOf: injected, at: range.upperBound)
                return doc
            }
            return injected + trimmed
        }
        return "<!doctype html><html data-theme=\"dark\"><head>\(injected)</head><body>\(trimmed)</body></html>"
    }
}

/// Renders an inline interactive HTML widget (`adi-ui` / `adi-snippet`) inside a transcript or note.
struct InlineSnippetView: View {
    let snippet: InlineSnippet
    var onSendMessage: ((String) -> Void)? = nil

    @Environment(\.openURL) private var openURL
    @State private var height: CGFloat = 140
    @State private var showingSource = false
    @State private var fullscreen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                LucideIcon(icon: .blocks, size: .sm)
                    .foregroundStyle(ADI.ink3)
                Text(snippet.title ?? "Interactive widget")
                    .font(ADI.sans(12.5, .medium))
                    .foregroundStyle(ADI.ink2)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Button {
                    showingSource.toggle()
                } label: {
                    LucideIcon(icon: .code, size: .sm, label: showingSource ? "Show preview" : "Show HTML")
                        .foregroundStyle(showingSource ? ADI.ink : ADI.ink3)
                        .padding(6)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Button {
                    fullscreen = true
                } label: {
                    LucideIcon(icon: .maximize2, size: .sm, label: "Expand widget")
                        .foregroundStyle(ADI.ink3)
                        .padding(6)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.leading, 12)
            .padding(.trailing, 6)
            .padding(.vertical, 2)
            Hairline()

            if showingSource {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(snippet.html)
                        .font(ADI.mono(12))
                        .foregroundStyle(ADI.code)
                        .textSelection(.enabled)
                        .padding(12)
                }
            } else {
                SnippetWebView(
                    html: snippet.renderedDocument(),
                    allowScroll: height >= 560,
                    onResize: { reported in
                        let clamped = min(max(reported, 64), 560)
                        if abs(clamped - height) >= 2 { height = clamped }
                    },
                    onMessage: { text in
                        onSendMessage?(text)
                    },
                    onLink: { url in
                        openURL(url)
                    }
                )
                .frame(height: height)
            }
        }
        .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(ADI.line, lineWidth: 1))
        .sheet(isPresented: $fullscreen) {
            NavigationStack {
                SnippetWebView(
                    html: snippet.renderedDocument(),
                    allowScroll: true,
                    onResize: { _ in },
                    onMessage: { text in
                        onSendMessage?(text)
                        fullscreen = false
                    },
                    onLink: { url in
                        fullscreen = false
                        openURL(url)
                    }
                )
                .background(ADI.bg)
                .navigationTitle(snippet.title ?? "Interactive widget")
                .adiInlineTitle()
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { fullscreen = false }
                    }
                }
            }
            #if os(macOS)
            .frame(minWidth: 680, minHeight: 520)
            #endif
        }
    }
}

// MARK: - Cross-platform sandboxed WKWebView for inline HTML snippets

#if os(iOS)
private struct SnippetWebView: UIViewRepresentable {
    let html: String
    let allowScroll: Bool
    let onResize: (CGFloat) -> Void
    let onMessage: (String) -> Void
    let onLink: (URL) -> Void

    func makeCoordinator() -> SnippetCoordinator {
        SnippetCoordinator(onResize: onResize, onMessage: onMessage, onLink: onLink)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(context.coordinator, name: "adiSnippet")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = allowScroll
        context.coordinator.loadedHTML = html
        view.loadHTMLString(html, baseURL: nil)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        view.scrollView.isScrollEnabled = allowScroll
        if context.coordinator.loadedHTML != html {
            context.coordinator.loadedHTML = html
            view.loadHTMLString(html, baseURL: nil)
        }
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: SnippetCoordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "adiSnippet")
    }
}
#else
private struct SnippetWebView: NSViewRepresentable {
    let html: String
    let allowScroll: Bool
    let onResize: (CGFloat) -> Void
    let onMessage: (String) -> Void
    let onLink: (URL) -> Void

    func makeCoordinator() -> SnippetCoordinator {
        SnippetCoordinator(onResize: onResize, onMessage: onMessage, onLink: onLink)
    }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(context.coordinator, name: "adiSnippet")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.setValue(false, forKey: "drawsBackground")
        context.coordinator.loadedHTML = html
        view.loadHTMLString(html, baseURL: nil)
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        if context.coordinator.loadedHTML != html {
            context.coordinator.loadedHTML = html
            view.loadHTMLString(html, baseURL: nil)
        }
    }

    static func dismantleNSView(_ view: WKWebView, coordinator: SnippetCoordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "adiSnippet")
    }
}
#endif

private final class SnippetCoordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let onResize: (CGFloat) -> Void
    let onMessage: (String) -> Void
    let onLink: (URL) -> Void
    var loadedHTML: String = ""

    init(
        onResize: @escaping (CGFloat) -> Void,
        onMessage: @escaping (String) -> Void,
        onLink: @escaping (URL) -> Void
    ) {
        self.onResize = onResize
        self.onMessage = onMessage
        self.onLink = onLink
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard let body = message.body as? [String: Any],
              let type = body["type"] as? String
        else { return }
        switch type {
        case "resize":
            if let height = body["height"] as? CGFloat {
                onResize(height)
            } else if let height = body["height"] as? Double {
                onResize(CGFloat(height))
            } else if let height = body["height"] as? Int {
                onResize(CGFloat(height))
            }
        case "message", "context":
            if let text = body["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                onMessage(text)
            }
        case "link":
            if let raw = body["url"] as? String, let url = URL(string: raw) {
                onLink(url)
            }
        default:
            break
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        // Allow initial `loadHTMLString` (`about:blank`); route user-clicked links externally.
        if navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url {
            onLink(url)
            decisionHandler(.cancel)
            return
        }
        if let scheme = navigationAction.request.url?.scheme?.lowercased(),
           scheme == "about" || scheme == "data"
        {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }
}
