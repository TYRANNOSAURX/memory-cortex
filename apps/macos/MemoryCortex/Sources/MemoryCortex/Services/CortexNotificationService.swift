import Foundation
import UserNotifications

struct CortexNotification: Equatable, Sendable {
    enum Kind: String, Sendable {
        case reviewQueueIncreased
        case healthDegraded
    }

    let kind: Kind
    let title: String
    let body: String
}

protocol CortexNotificationDelivering: Sendable {
    func requestAuthorization() async -> Bool
    func deliver(_ notification: CortexNotification) async throws
}

protocol CortexNotificationMonitorSleeping: Sendable {
    func sleepUntilNextPoll() async throws
}

protocol CortexLiveObservationSleeping: Sendable {
    func sleepUntilNextPoll() async throws
}

struct SystemCortexLiveObservationSleeper: CortexLiveObservationSleeping {
    let interval: Duration

    init(interval: Duration = .seconds(2)) {
        self.interval = interval
    }

    func sleepUntilNextPoll() async throws {
        try await Task.sleep(for: interval)
    }
}

struct SystemCortexNotificationMonitorSleeper: CortexNotificationMonitorSleeping {
    let interval: Duration

    init(interval: Duration = .seconds(300)) {
        self.interval = interval
    }

    func sleepUntilNextPoll() async throws {
        try await Task.sleep(for: interval)
    }
}

actor SystemCortexNotificationDelivery: CortexNotificationDelivering {
    func requestAuthorization() async -> Bool {
        do {
            return try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        } catch {
            return false
        }
    }

    func deliver(_ notification: CortexNotification) async throws {
        let content = UNMutableNotificationContent()
        content.title = notification.title
        content.body = notification.body
        content.sound = .default
        let request = UNNotificationRequest(
            identifier: "memory-cortex.\(notification.kind.rawValue).\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        try await UNUserNotificationCenter.current().add(request)
    }
}

#if DEBUG
actor RecordingCortexNotificationDelivery: CortexNotificationDelivering {
    private(set) var notifications: [CortexNotification] = []
    var authorizationGranted = true

    func requestAuthorization() async -> Bool { authorizationGranted }
    func deliver(_ notification: CortexNotification) async throws { notifications.append(notification) }
}
#endif
