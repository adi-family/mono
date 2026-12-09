import Darwin
import Foundation
import MachO
import Security

/// Root XPC daemon registered via `SMAppService.daemon` (`Contents/Library/LaunchDaemons/`).
///
/// Runs on demand as root when `ADI.app` connects over Mach XPC, verifies that the calling process
/// belongs to the same Apple Developer Team ID, and executes the bundled `adi-mono dns install-route`
/// to configure `/etc/resolver/<domain>`, the front-door daemon, and System Keychain SSL CA trust.
@main
enum HelperMain {
    static func main() {
        let execURL = Self.executableURL()
        let contentsURL = execURL.deletingLastPathComponent().deletingLastPathComponent()
        let infoURL = contentsURL.appendingPathComponent("Info.plist")
        let info = (try? Data(contentsOf: infoURL))
            .flatMap { try? PropertyListSerialization.propertyList(from: $0, format: nil) as? [String: Any] }
        let labelPrefix = (info?["ADILabelPrefix"] as? String)
            .flatMap { $0.isEmpty ? nil : $0 } ?? "family.adi.app"
        let serviceName = "\(labelPrefix).helper"
        let cliURL = contentsURL.appendingPathComponent("Resources/adi-mono")

        let delegate = HelperDelegate(cliURL: cliURL, expectedTeamID: Self.ownTeamID())
        let listener = NSXPCListener(machServiceName: serviceName)
        listener.delegate = delegate
        listener.resume()
        RunLoop.current.run()
    }

    /// Resolve the real absolute path of this executable via `_NSGetExecutablePath`.
    /// `launchd` passes `BundleProgram` (`Contents/MacOS/adi-helper`) as `argv[0]` with cwd `/`,
    /// so `CommandLine.arguments[0]` alone resolves to `/Contents/MacOS/adi-helper`.
    private static func executableURL() -> URL {
        var size: UInt32 = 0
        _NSGetExecutablePath(nil, &size)
        var buffer = [CChar](repeating: 0, count: Int(size))
        if _NSGetExecutablePath(&buffer, &size) == 0 {
            let path = String(cString: buffer)
            return URL(fileURLWithPath: path).resolvingSymlinksInPath()
        }
        return (Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0]))
            .resolvingSymlinksInPath()
    }

    /// Our own Apple Developer Team ID from the code signature. When signed with a Developer ID
    /// certificate, every XPC peer must carry this exact Team ID.
    private static func ownTeamID() -> String? {
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
        return teamID(of: code)
    }

    static func teamID(of pid: pid_t) -> String? {
        let attrs: NSDictionary = [kSecGuestAttributePid: pid]
        var code: SecCode?
        guard SecCodeCopyGuestWithAttributes(nil, attrs, [], &code) == errSecSuccess,
              let code
        else { return nil }
        return teamID(of: code)
    }

    private static func teamID(of code: SecCode) -> String? {
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess,
              let staticCode
        else { return nil }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let dict = info as? [String: Any]
        else { return nil }
        return dict[kSecCodeInfoTeamIdentifier as String] as? String
    }
}

private final class HelperDelegate: NSObject, NSXPCListenerDelegate, ADIHelperProtocol {
    let cliURL: URL
    let expectedTeamID: String?

    init(cliURL: URL, expectedTeamID: String?) {
        self.cliURL = cliURL
        self.expectedTeamID = expectedTeamID
    }

    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
        if let expectedTeamID {
            guard HelperMain.teamID(of: connection.processIdentifier) == expectedTeamID else {
                return false
            }
        }
        connection.exportedInterface = NSXPCInterface(with: ADIHelperProtocol.self)
        connection.exportedObject = self
        connection.resume()
        return true
    }

    func setupDNSAndSecurity(
        flavor: String,
        homeDir: String,
        uid: UInt32,
        gid: UInt32,
        reply: @escaping (Int32, String) -> Void
    ) {
        let validFlavor = !flavor.isEmpty && flavor.allSatisfy {
            $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_")
        }
        guard validFlavor else {
            reply(-1, "Invalid flavor identifier.")
            return
        }
        var isDir: ObjCBool = false
        guard homeDir.hasPrefix("/"),
              FileManager.default.fileExists(atPath: homeDir, isDirectory: &isDir),
              isDir.boolValue
        else {
            reply(-1, "Invalid home directory.")
            return
        }
        guard FileManager.default.isExecutableFile(atPath: cliURL.path) else {
            reply(-1, "Bundled adi-mono CLI not found at \(cliURL.path).")
            return
        }

        let proc = Process()
        proc.executableURL = cliURL
        proc.arguments = ["--flavor", flavor, "dns", "install-route"]
        var env = ProcessInfo.processInfo.environment
        env["HOME"] = homeDir
        env["ADI_FLAVOR"] = flavor
        env["ADI_REAL_UID"] = String(uid)
        env["ADI_REAL_GID"] = String(gid)
        proc.environment = env

        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe
        do {
            try proc.run()
        } catch {
            reply(-1, "Failed to launch adi-mono: \(error.localizedDescription)")
            return
        }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        let output = String(data: data, encoding: .utf8) ?? ""
        let status: Int32 = (proc.terminationStatus == 0 && !output.contains("failed ("))
            ? 0
            : (proc.terminationStatus == 0 ? -1 : proc.terminationStatus)
        reply(status, output)
        // Exit shortly after replying so launchd always spawns the current on-disk helper on the
        // next request and the daemon does not sit idle in memory.
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { exit(0) }
    }
}
