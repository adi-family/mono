import Darwin
import Foundation
import LocalAuthentication
import Security
import ServiceManagement

/// Drives `SMAppService.daemon` (`Contents/Library/LaunchDaemons/<label>.helper.plist`) behind
/// native macOS Touch ID (`LAContext`), avoiding the `osascript` / `AuthorizationExecuteWithPrivileges`
/// password-only dialog.
enum HelperClient {
    enum Outcome {
        case succeeded
        case cancelled
        case needsApproval
        case failed(String)
    }

    static var daemonPlistName: String { "\(Core.labelPrefix).helper.plist" }
    static var machServiceName: String { "\(Core.labelPrefix).helper" }

    static func openBackgroundSettings() {
        SMAppService.openSystemSettingsLoginItems()
    }

    /// True when the active front-door CA (`~/.adi/mono/dns/tls/ca.pem`) is already trusted in
    /// the macOS user or admin trust store.
    static func isFrontDoorCATrusted() -> Bool {
        guard let pem = try? String(contentsOf: Core.frontDoorCA, encoding: .utf8) else {
            return false
        }
        let base64 = pem
            .components(separatedBy: .newlines)
            .filter { !$0.hasPrefix("-----") }
            .joined()
        guard let der = Data(base64Encoded: base64),
              let cert = SecCertificateCreateWithData(nil, der as CFData)
        else {
            return false
        }
        var existing: CFArray?
        return SecTrustSettingsCopyTrustSettings(cert, .user, &existing) == errSecSuccess
            || SecTrustSettingsCopyTrustSettings(cert, .admin, &existing) == errSecSuccess
    }

    /// Authenticate with Touch ID (or Apple Watch / password fallback), register the bundled
    /// `SMAppService.daemon` if needed, and ask it over XPC to set up DNS + front door + SSL CA.
    static func setupDNSAndSecurity() async -> Outcome {
        // 1. Native Touch ID / biometric prompt.
        let auth = await authenticateWithTouchID(
            reason: "set up local .\(Core.domain) DNS routing and trust ADI's local SSL certificate"
        )
        switch auth {
        case .allowed:
            break
        case .cancelled:
            return .cancelled
        case let .failed(message):
            return .failed(message)
        }

        // 2. Ensure the bundled SMAppService LaunchDaemon is registered and approved.
        let service = SMAppService.daemon(plistName: daemonPlistName)
        switch service.status {
        case .enabled:
            break
        case .requiresApproval:
            return .needsApproval
        case .notRegistered, .notFound:
            do {
                try service.register()
            } catch {
                // `register()` returns an error when the user must first approve the background
                // item in System Settings → Login Items; re-check status to distinguish that from
                // a signing/configuration error.
                if service.status == .requiresApproval {
                    return .needsApproval
                }
                return .failed(error.localizedDescription)
            }
            if service.status == .requiresApproval {
                return .needsApproval
            }
        @unknown default:
            break
        }

        // 3. Call the root XPC helper to install `/etc/resolver` and the front-door daemon.
        let result = await callHelper()
        guard result.status == 0 else {
            return .failed(result.output.isEmpty ? "Helper exited with status \(result.status)." : result.output)
        }

        // 4. Trust the front door's local SSL CA in the user's trust store from the GUI app
        // (SecTrustSettingsSetTrustSettings requires an interactive GUI session, which a headless
        // LaunchDaemon does not have; in the user domain it prompts natively with Touch ID).
        if let err = await Task.detached(priority: .userInitiated, operation: { trustFrontDoorCA() }).value {
            return .failed(err)
        }
        return .succeeded
    }

    private static func trustFrontDoorCA() -> String? {
        let deadline = Date().addingTimeInterval(5)
        while !FileManager.default.fileExists(atPath: Core.frontDoorCA.path), Date() < deadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        guard let pem = try? String(contentsOf: Core.frontDoorCA, encoding: .utf8) else {
            return nil
        }
        let base64 = pem
            .components(separatedBy: .newlines)
            .filter { !$0.hasPrefix("-----") }
            .joined()
        guard let der = Data(base64Encoded: base64),
              let cert = SecCertificateCreateWithData(nil, der as CFData)
        else {
            return "Could not decode local CA certificate."
        }
        var existing: CFArray?
        if SecTrustSettingsCopyTrustSettings(cert, .user, &existing) == errSecSuccess
            || SecTrustSettingsCopyTrustSettings(cert, .admin, &existing) == errSecSuccess {
            return nil
        }
        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassCertificate,
            kSecValueRef as String: cert,
        ]
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        guard addStatus == errSecSuccess || addStatus == errSecDuplicateItem else {
            return "Could not add CA certificate to keychain (\(addStatus))."
        }
        let settings: [[String: Any]] = [
            [kSecTrustSettingsResult as String: SecTrustSettingsResult.trustRoot.rawValue],
        ]
        let trustStatus = SecTrustSettingsSetTrustSettings(cert, .user, settings as CFArray)
        if trustStatus == errSecSuccess {
            pruneStaleFrontDoorCAs(keepingDER: der)
            return nil
        }
        if trustStatus == errSecUserCanceled {
            return nil
        }
        return "Could not trust CA certificate (\(trustStatus))."
    }

    /// Remove older `adi local CA` certificates from the user keychain so a rotated CA does not
    /// leave behind duplicate same-subject roots with stale keys.
    private static func pruneStaleFrontDoorCAs(keepingDER activeDER: Data) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassCertificate,
            kSecMatchLimit as String: kSecMatchLimitAll,
            kSecReturnRef as String: true,
        ]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let certs = result as? [SecCertificate]
        else {
            return
        }
        for candidate in certs {
            guard (SecCertificateCopySubjectSummary(candidate) as String?) == "adi local CA" else {
                continue
            }
            let candidateDER = SecCertificateCopyData(candidate) as Data
            guard candidateDER != activeDER else { continue }
            _ = SecTrustSettingsRemoveTrustSettings(candidate, .user)
            let deleteQuery: [String: Any] = [
                kSecClass as String: kSecClassCertificate,
                kSecValueRef as String: candidate,
            ]
            _ = SecItemDelete(deleteQuery as CFDictionary)
        }
    }

    private enum AuthResult {
        case allowed
        case cancelled
        case failed(String)
    }

    private static func authenticateWithTouchID(reason: String) async -> AuthResult {
        let context = LAContext()
        var policyError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &policyError) else {
            return .failed(policyError?.localizedDescription ?? "Authentication is unavailable on this Mac.")
        }
        return await withCheckedContinuation { continuation in
            context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, error in
                if ok {
                    continuation.resume(returning: .allowed)
                    return
                }
                if let laError = error as? LAError,
                   [.userCancel, .systemCancel, .appCancel].contains(laError.code) {
                    continuation.resume(returning: .cancelled)
                    return
                }
                continuation.resume(returning: .failed(error?.localizedDescription ?? "Authentication failed."))
            }
        }
    }

    private static func callHelper() async -> (status: Int32, output: String) {
        await withCheckedContinuation { continuation in
            let connection = NSXPCConnection(machServiceName: machServiceName, options: .privileged)
            connection.remoteObjectInterface = NSXPCInterface(with: ADIHelperProtocol.self)

            let lock = NSLock()
            var finished = false
            func finish(_ status: Int32, _ output: String) {
                lock.lock()
                defer { lock.unlock() }
                guard !finished else { return }
                finished = true
                connection.invalidate()
                continuation.resume(returning: (status, output))
            }

            connection.interruptionHandler = {
                finish(-1, "Connection to ADI helper was interrupted.")
            }
            connection.invalidationHandler = {
                finish(-1, "Could not connect to ADI helper. Check System Settings → Login Items.")
            }
            connection.resume()

            let proxy = connection.remoteObjectProxyWithErrorHandler { error in
                finish(-1, error.localizedDescription)
            } as? ADIHelperProtocol

            guard let proxy else {
                finish(-1, "Failed to obtain ADI helper proxy.")
                return
            }

            let homeDir = FileManager.default.homeDirectoryForCurrentUser.path
            proxy.setupDNSAndSecurity(
                flavor: Core.flavorId,
                homeDir: homeDir,
                uid: getuid(),
                gid: getgid()
            ) { status, output in
                finish(status, output)
            }
        }
    }
}
