import AppKit
import SwiftUI

struct SettingsView: View {
    let store: AppStore
    let installations: LocalInstallationCatalog

    @AppStorage("appearanceMode") private var appearanceMode = AppearancePreference.system.rawValue
    @AppStorage("menuRefreshIntervalSeconds") private var refreshIntervalSeconds = 60
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false
    @State private var launchAtLogin = LaunchAtLoginController()
    @State private var notifications = NotificationPermissionController()
    @State private var setupCommandCopied = false
    @State private var notificationChangeInFlight = false

    var body: some View {
        TabView {
            generalTab
                .tabItem { Label("General", systemImage: "gearshape") }
            privacyTab
                .tabItem { Label("Privacy", systemImage: "lock.shield") }
            engineTab
                .tabItem { Label("Engine", systemImage: "memorychip") }
        }
        .frame(width: 540, height: 430)
        .scenePadding()
        .task {
            launchAtLogin.refresh()
            installations.refresh()
            await notifications.refresh()
            AppearancePreference.apply(appearanceMode)
        }
        .onChange(of: appearanceMode) { _, newValue in
            AppearancePreference.apply(newValue)
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            launchAtLogin.refresh()
            installations.refresh()
            Task { await notifications.refresh() }
        }
    }

    private var generalTab: some View {
        Form {
            Section("Appearance") {
                Picker("Appearance", selection: $appearanceMode) {
                    ForEach(AppearancePreference.allCases) { preference in
                        Text(preference.title).tag(preference.rawValue)
                    }
                }
                .pickerStyle(.segmented)
            }

            Section("Experience") {
                Toggle("Show technical details", isOn: $showTechnicalDetails)
                Text("Off is recommended. Memory Cortex keeps identifiers, revisions, protocol versions, and engine paths out of the everyday experience while preserving them for troubleshooting.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Menu bar") {
                Picker("Refresh while open", selection: $refreshIntervalSeconds) {
                    Text("Manual").tag(0)
                    Text("30 seconds").tag(30)
                    Text("1 minute").tag(60)
                    Text("5 minutes").tag(300)
                    Text("15 minutes").tag(900)
                }
                Text("Recent activity refreshes while the menu-bar window is open. When notifications are enabled, a separate five-minute summary check runs only while connected and unlocked.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Login and notifications") {
                Toggle("Launch at login", isOn: Binding(
                    get: { launchAtLogin.isEnabled },
                    set: { launchAtLogin.setEnabled($0) }
                ))
                .disabled(launchAtLogin.isUnavailable)

                LabeledContent("Login item status", value: launchAtLogin.statusText)
                if launchAtLogin.status == .requiresApproval {
                    Button("Open Login Items Settings") { launchAtLogin.openSystemSettings() }
                }
                if launchAtLogin.lastOperationFailed {
                    Label("macOS did not accept the login-item change. The displayed status is the value read back from the system.", systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(Color.cortexAmber)
                }

                Toggle("Enable notifications", isOn: Binding(
                    get: { store.notificationsEnabled },
                    set: { enabled in
                        guard !notificationChangeInFlight else { return }
                        notificationChangeInFlight = true
                        Task {
                            await store.setNotificationsEnabled(enabled)
                            await notifications.refresh()
                            notificationChangeInFlight = false
                        }
                    }
                ))
                .disabled(notificationChangeInFlight)
                LabeledContent("Notification permission", value: notifications.statusText)
                Text("Enabling requests macOS permission once. Notifications contain status only: the decision-queue count increases or observed health deteriorates. Memory values and source content are never included.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
    }

    private var privacyTab: some View {
        Form {
            Section("Memory content lock") {
                Toggle("Require device authentication to view memory content", isOn: Binding(
                    get: { store.privacyLockEnabled },
                    set: { enabled in
                        if enabled {
                            store.enablePrivacyLock()
                        } else {
                            Task { await store.disablePrivacyLock() }
                        }
                    }
                ))

                LabeledContent("Current state", value: store.isPrivacyLocked ? "Locked" : "Unlocked")
                if store.privacyLockEnabled {
                    Button(store.isPrivacyLocked ? "Unlock Now…" : "Lock Now") {
                        if store.isPrivacyLocked {
                            Task { await store.unlockPrivacy() }
                        } else {
                            store.lockPrivacy()
                        }
                    }
                }
                Text("Locking immediately clears memory values, activity, decision candidates, and cleanup previews from app state and the accessibility tree.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Retention boundary") {
                Label("Retractions preserve append-only audit history.", systemImage: "clock.arrow.circlepath")
                Label("Hard privacy erasure is unavailable in bridge protocol 1.", systemImage: "nosign")
            }
        }
        .formStyle(.grouped)
    }

    private var engineTab: some View {
        Form {
            if !store.isPrivacyLocked {
                Section("Memory installation") {
                    installationPicker
                }
            }

            Section("Connection") {
                if store.isPrivacyLocked {
                    Label("Engine details are hidden while memory content is locked.", systemImage: "lock.fill")
                        .foregroundStyle(.secondary)
                        .accessibilityElement(children: .combine)
                } else {
                    LabeledContent("Status", value: store.connectionState.label)
                    LabeledContent("Memory space", value: store.activeSpaceName)
                    LabeledContent("How it runs", value: profileLabel)
                    Button("Reconnect") {
                        Task { await store.reconnect() }
                    }
                    .disabled(store.connectionState == .connecting)
                }
            }

            if needsAppUpdate {
                Section("Update needed") {
                    Label("The app and bundled memory engine cannot communicate with each other.", systemImage: "arrow.down.app.fill")
                        .foregroundStyle(Color.cortexAmber)
                    Text("Reinstall or update Memory Cortex.app from one matching build, then reopen it. Selecting or creating another memory installation will not repair a protocol mismatch.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else if needsConnectionRecovery {
                Section("Recovery") {
                    Text("Memory Cortex could not open the selected installation. Choose another installed memory above or try Reconnect.")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    if installations.installations.isEmpty {
                        Text("No usable local installation was found. The setup button above copies a command that creates a basic local memory space without models.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if showTechnicalDetails {
                Section("Bundled runtime") {
                    LabeledContent("Installation ID", value: store.configuredInstallationID)
                    LabeledContent("Bridge", value: store.hello?.bridgeVersion ?? "Unavailable")
                    LabeledContent("Node.js", value: "22.23.1 arm64")
                    Text("Production uses only the engine inside Memory Cortex.app. PATH overrides are ignored; only a bounded set of basic user, locale, time-zone, home, and temporary-directory values is forwarded.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .formStyle(.grouped)
    }

    @ViewBuilder
    private var installationPicker: some View {
        if installations.installations.isEmpty {
            Label("No usable local installations found", systemImage: "externaldrive.badge.questionmark")
                .foregroundStyle(.secondary)
            Button(setupCommandCopied ? "Basic Setup Command Copied" : "Copy Basic Setup Command") {
                copySetupCommand()
            }
        } else {
            HStack {
                Picker("Installation", selection: installationBinding) {
                    if installations.installation(id: store.configuredInstallationID) == nil {
                        Text("Unavailable selection").tag(store.configuredInstallationID)
                    }
                    ForEach(installations.installations) { installation in
                        Text(installation.title).tag(installation.id)
                    }
                }
                .disabled(store.connectionState == .connecting)

                Button {
                    installations.refresh()
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .help("Look for installed memories again")
                .accessibilityLabel("Refresh installed memories")
            }

            if let selectedInstallation {
                Text(selectedInstallation.detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Text("Switching reconnects immediately. Each installation keeps its own storage and is never combined with another.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var installationBinding: Binding<String> {
        Binding(
            get: { store.configuredInstallationID },
            set: { installID in
                guard installations.installation(id: installID) != nil else { return }
                Task { await store.switchInstallation(to: installID) }
            }
        )
    }

    private var selectedInstallation: LocalInstallation? {
        installations.installation(id: store.configuredInstallationID)
    }

    private var profileLabel: String {
        switch store.hello?.profile {
        case "codex-hybrid": "Local storage + Codex"
        case "exact-only": "Local exact search"
        case "local-private", "ollama-local": "Fully local"
        case "openai-compatible": "Local storage + chosen provider"
        case .none: "Unavailable"
        case let .some(profile): profile.replacingOccurrences(of: "-", with: " ").capitalized
        }
    }

    private var needsConnectionRecovery: Bool {
        store.connectionState == .offline
    }

    private var needsAppUpdate: Bool {
        store.connectionState == .incompatible
    }

    private func copySetupCommand() {
        guard let resources = Bundle.main.resourceURL else { return }
        let node = resources.appending(path: "Engine/node").path
        let cli = resources.appending(path: "Engine/cli/bin.js").path
        let command = "\(Self.shellQuote(node)) \(Self.shellQuote(cli)) init local --install-id default --profile exact-only --space Personal --yes"
        NSPasteboard.general.clearContents()
        setupCommandCopied = NSPasteboard.general.setString(command, forType: .string)
    }

    private static func shellQuote(_ value: String) -> String {
        "'\(value.replacingOccurrences(of: "'", with: "'\\''"))'"
    }
}
