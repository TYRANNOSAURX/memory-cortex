import AppKit
import Observation
import ServiceManagement
import UserNotifications

enum AppearancePreference: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }

    var title: String {
        switch self {
        case .system: "System"
        case .light: "Light"
        case .dark: "Dark"
        }
    }

    @MainActor
    static func apply(_ rawValue: String) {
        switch AppearancePreference(rawValue: rawValue) ?? .system {
        case .system: NSApp.appearance = nil
        case .light: NSApp.appearance = NSAppearance(named: .aqua)
        case .dark: NSApp.appearance = NSAppearance(named: .darkAqua)
        }
    }
}

@MainActor
@Observable
final class LaunchAtLoginController {
    private(set) var status = SMAppService.mainApp.status
    private(set) var lastOperationFailed = false

    var isEnabled: Bool { status == .enabled }
    var isUnavailable: Bool { status == .notFound }

    var statusText: String {
        switch status {
        case .enabled: "Registered"
        case .notRegistered: "Not registered"
        case .requiresApproval: "Approval required in System Settings"
        case .notFound: "Unavailable for this app build"
        @unknown default: "Unknown system state"
        }
    }

    func refresh() {
        status = SMAppService.mainApp.status
    }

    func setEnabled(_ enabled: Bool) {
        lastOperationFailed = false
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
        } catch {
            lastOperationFailed = true
        }
        refresh()
    }

    func openSystemSettings() {
        SMAppService.openSystemSettingsLoginItems()
        refresh()
    }
}

@MainActor
@Observable
final class NotificationPermissionController {
    enum State: Equatable {
        case checking
        case notDetermined
        case denied
        case authorized
        case provisional
        case ephemeral
        case unknown
    }

    private(set) var state: State = .checking

    var statusText: String {
        switch state {
        case .checking: "Checking system permission…"
        case .notDetermined: "Not requested"
        case .denied: "Denied in System Settings"
        case .authorized: "Allowed"
        case .provisional: "Provisionally allowed"
        case .ephemeral: "Temporarily allowed"
        case .unknown: "Unknown system state"
        }
    }

    func refresh() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        state = Self.state(from: settings.authorizationStatus)
    }

    private static func state(from status: UNAuthorizationStatus) -> State {
        switch status {
        case .notDetermined: .notDetermined
        case .denied: .denied
        case .authorized: .authorized
        case .provisional: .provisional
        case .ephemeral: .ephemeral
        @unknown default: .unknown
        }
    }
}
