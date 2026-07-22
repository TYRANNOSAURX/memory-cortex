import Foundation

enum AppComposition {
    static func productionBridge() -> any CortexBridgeClient {
        StdioCortexBridgeClient()
    }

    @MainActor
    static func productionStore() -> AppStore {
        AppStore(bridge: productionBridge())
    }

#if DEBUG
    @MainActor
    static func previewStore() -> AppStore {
        AppStore(
            bridge: MockCortexBridgeClient(),
            authenticator: ImmediatePrivacyAuthenticator(),
            defaults: UserDefaults(suiteName: "MemoryCortexPreview") ?? .standard
        )
    }
#endif
}
