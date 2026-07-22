import Foundation
import LocalAuthentication

protocol PrivacyAuthenticating: Sendable {
    func authenticate(reason: String) async throws
}

struct SystemPrivacyAuthenticator: PrivacyAuthenticating {
    func authenticate(reason: String) async throws {
        let context = LAContext()
        context.localizedCancelTitle = "Keep Locked"
        try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
    }
}

struct ImmediatePrivacyAuthenticator: PrivacyAuthenticating {
    func authenticate(reason _: String) async throws {}
}
