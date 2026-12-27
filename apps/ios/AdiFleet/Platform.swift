import CoreText
import Foundation
import SwiftUI

#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// Cross-platform helpers shared between the iOS and native macOS builds of adi Fleet.
enum Platform {
    static var isMacOS: Bool {
        #if os(macOS)
        true
        #else
        false
        #endif
    }

    static func copy(_ text: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }

    @MainActor
    static func openExternal(_ url: URL) {
        #if canImport(UIKit)
        UIApplication.shared.open(url)
        #elseif canImport(AppKit)
        NSWorkspace.shared.open(url)
        #endif
    }

    /// Register the bundled Geist / Geist Mono variable TTFs on macOS so `ADI.sans` and `ADI.mono`
    /// resolve to them immediately at launch without relying solely on `ATSApplicationFontsPath`.
    static func registerBundledFonts() {
        #if os(macOS)
        for name in ["Geist[wght]", "GeistMono[wght]"] {
            if let url = Bundle.main.url(forResource: name, withExtension: "ttf") {
                CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
            }
        }
        #endif
    }
}

extension ToolbarItemPlacement {
    /// Leading navigation toolbar slot across both iOS and macOS.
    static var adiLeading: ToolbarItemPlacement {
        #if os(iOS)
        .topBarLeading
        #else
        .navigation
        #endif
    }
}

extension View {
    /// Inline navigation title on iOS; standard window title on macOS.
    @ViewBuilder
    func adiInlineTitle() -> some View {
        #if os(iOS)
        navigationBarTitleDisplayMode(.inline)
        #else
        self
        #endif
    }

    /// Hide the bottom tab bar on pushed iOS detail screens; no-op on macOS.
    @ViewBuilder
    func adiHideTabBar() -> some View {
        #if os(iOS)
        toolbar(.hidden, for: .tabBar)
        #else
        self
        #endif
    }

    /// Disable automatic capitalization on iOS text inputs; no-op on macOS.
    @ViewBuilder
    func adiNoAutocap() -> some View {
        #if os(iOS)
        textInputAutocapitalization(.never)
        #else
        self
        #endif
    }

    /// Hide a row's top/all separator cleanly across platforms.
    @ViewBuilder
    func adiHideRowSeparator(_ edges: VerticalEdge.Set = .all) -> some View {
        listRowSeparator(.hidden, edges: edges)
    }
}
