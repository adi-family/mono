import Foundation

/// XPC interface exported by `Contents/MacOS/adi-helper` (an `SMAppService.daemon` bundled inside
/// `ADI.app/Contents/Library/LaunchDaemons/`).
///
/// Compiled into both `ADI` and `adi-helper` so the wire contract has one definition.
@objc(ADIHelperProtocol)
protocol ADIHelperProtocol {
    func setupDNSAndSecurity(
        flavor: String,
        homeDir: String,
        uid: UInt32,
        gid: UInt32,
        reply: @escaping (Int32, String) -> Void
    )
}
