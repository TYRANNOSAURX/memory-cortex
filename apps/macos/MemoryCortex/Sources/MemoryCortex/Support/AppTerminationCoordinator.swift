import Foundation

protocol AppShutdownCoordinating: Sendable {
    func shutdown() async
}

final class AppTerminationCoordinator: AppShutdownCoordinating, @unchecked Sendable {
    static let shared = AppTerminationCoordinator()

    private let lock = NSLock()
    private var bridge: (any CortexBridgeClient)?

    private init() {}

    func register(_ bridge: any CortexBridgeClient) {
        lock.lock()
        self.bridge = bridge
        lock.unlock()
    }

    func shutdown() async {
        let bridge = lock.withLock { self.bridge }
        guard let bridge else { return }
        await bridge.stop()
    }
}
