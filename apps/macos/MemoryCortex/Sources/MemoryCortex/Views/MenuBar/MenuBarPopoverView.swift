import AppKit
import SwiftUI

struct MenuBarPopoverView: View {
    let store: AppStore
    let installations: LocalInstallationCatalog

    @Environment(\.openWindow) private var openWindow
    @AppStorage("appearanceMode") private var appearanceMode = AppearancePreference.system.rawValue
    @AppStorage("menuRefreshIntervalSeconds") private var refreshIntervalSeconds = 60

    var body: some View {
        Group {
            if store.isPrivacyLocked {
                lockedContent
            } else {
                unlockedContent
                    .task(id: refreshIntervalSeconds) {
                        await runRefreshLoop()
                    }
            }
        }
        .frame(width: 360)
        .background(.regularMaterial)
        .task {
            installations.refresh()
            AppearancePreference.apply(appearanceMode)
        }
    }

    private var unlockedContent: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Divider()
            statusSection
            Divider()
            recentSection
            Divider()
            actions
        }
    }

    private var lockedContent: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "lock.shield.fill")
                    .font(.title2)
                    .foregroundStyle(Color.cortexTeal)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Memory Cortex")
                        .font(.headline)
                    Text("Memory content is locked")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Label(store.connectionState.label, systemImage: "circle.fill")
                .font(.caption)
                .foregroundStyle(.secondary)
                .accessibilityLabel("Engine status: \(store.connectionState.label)")

            Button("Unlock Memory Content…") {
                Task { await store.unlockPrivacy() }
            }
            .buttonStyle(.borderedProminent)

            Divider()

            Button("Quit Memory Cortex") {
                NSApplication.shared.terminate(nil)
            }
            .buttonStyle(.plain)
            .keyboardShortcut("q", modifiers: .command)
        }
        .padding(16)
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        HStack(spacing: 12) {
            Image(systemName: "square.stack.3d.up.fill")
                .font(.title2)
                .foregroundStyle(Color.cortexTeal)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text("Memory Cortex")
                    .font(.headline)
                Text(store.activeSpaceName)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            Button {
                Task { await store.refreshMenuBarSnapshot() }
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.plain)
            .disabled(store.isLoading || !store.isConnected)
            .accessibilityLabel("Refresh menu-bar status")
            .help("Refresh menu-bar status")
        }
        .padding(16)
    }

    private var statusSection: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) {
                StatusDot(status: store.connectionState.rawValue)
                Text(store.connectionState.label)
                    .font(.callout.weight(.semibold))
                Spacer()
                if let summary = store.summary {
                    Text("Updated \(summary.updatedAt.cortexRelative)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Text(statusExplanation)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            if !installations.installations.isEmpty && (
                installations.installations.count > 1 ||
                selectedInstallation == nil ||
                store.connectionState == .offline ||
                store.connectionState == .incompatible
            ) {
                Picker("Installation", selection: installationBinding) {
                    if selectedInstallation == nil {
                        Text("Unavailable selection").tag(store.configuredInstallationID)
                    }
                    ForEach(installations.installations) { installation in
                        Text(installation.menuTitle).tag(installation.id)
                    }
                }
                .disabled(store.connectionState == .connecting)
                .accessibilityHint("Switches to separate memory storage and reconnects immediately")
            }

            if store.configuredSpaces.count > 1 {
                Picker("Space", selection: activeSpaceBinding) {
                    ForEach(store.configuredSpaces, id: \.spaceHandle) { space in
                        Text(SafeDisplay.text(space.displayName, limit: 30))
                            .tag(space.spaceHandle)
                    }
                }
                .labelsHidden()
                .accessibilityLabel("Active memory space")
            }

            if store.connectionState == .offline || store.connectionState == .incompatible {
                Button("Reconnect") {
                    Task { await store.reconnect() }
                }
                .disabled(store.connectionState == .connecting)
            }
        }
        .padding(16)
    }

    private var recentSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Recent memory changes", systemImage: "clock.arrow.2.circlepath")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                pendingReviewLabel
            }

            if let events = store.activity?.events.prefix(3), !events.isEmpty {
                ForEach(Array(events)) { event in
                    menuActivityRow(event)
                }
                if store.activity?.earlierEventsMayExist == true {
                    Text("Earlier saved changes may exist.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            } else if store.isConnected {
                Text("No saved changes in the recent activity window.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Text("Recent activity is unavailable while disconnected.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(16)
    }

    @ViewBuilder
    private var pendingReviewLabel: some View {
        if let summary = store.summary {
            Text(SafeDisplay.decisionCount(
                summary.ledger.counts.pendingReview,
                partial: summary.ledger.countsPartial
            ))
                .font(.caption)
                .foregroundStyle(summary.ledger.counts.pendingReview > 0 ? Color.cortexAmber : .secondary)
                .accessibilityLabel(SafeDisplay.reviewNeed(
                    summary.ledger.counts.pendingReview,
                    partial: summary.ledger.countsPartial
                ))
        } else {
            Text("Decisions unavailable")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var actions: some View {
        VStack(spacing: 0) {
            Button {
                openWindow(id: "main")
                AppWindowController.showMainWindow()
            } label: {
                actionLabel("Open Memory Cortex", systemImage: "macwindow")
            }
            .buttonStyle(.plain)
            .keyboardShortcut("o", modifiers: [.command, .option])

            if store.privacyLockEnabled {
                Button {
                    if store.isPrivacyLocked {
                        Task { await store.unlockPrivacy() }
                    } else {
                        store.lockPrivacy()
                    }
                } label: {
                    actionLabel(
                        store.isPrivacyLocked ? "Unlock memory content" : "Lock memory content",
                        systemImage: store.isPrivacyLocked ? "lock.open" : "lock"
                    )
                }
                .buttonStyle(.plain)
            }

            SettingsLink {
                actionLabel("Settings…", systemImage: "gearshape")
            }
            .buttonStyle(.plain)
            .keyboardShortcut(",", modifiers: .command)

            Button {
                NSApplication.shared.terminate(nil)
            } label: {
                actionLabel("Quit Memory Cortex", systemImage: "power")
            }
            .buttonStyle(.plain)
            .keyboardShortcut("q", modifiers: .command)
        }
        .padding(.vertical, 7)
    }

    private var activeSpaceBinding: Binding<String> {
        Binding(
            get: { store.activeSpaceHandle ?? "" },
            set: { handle in Task { await store.switchSpace(to: handle) } }
        )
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

    private var statusExplanation: String {
        guard let summary = store.summary else {
            return SafeDisplay.text(store.connectionMessage, limit: 160)
        }
        if summary.observation.liveProcessingAvailable {
            if let sessions = summary.observation.activeMcpSessions {
                return "The engine reports live processing and \(sessions.formatted()) active \(sessions == 1 ? "session" : "sessions")."
            }
            return "The engine reports live processing. Saved changes are shown below."
        }
        switch store.liveObservationState {
        case .watching:
            return "Watching saved memory. Commits from connected tools appear automatically."
        case let .delayed(lastSuccessfulAt, diagnosticCode):
            if let lastSuccessfulAt {
                return "The live view is delayed; the last good snapshot is from \(lastSuccessfulAt.cortexRelative). [\(diagnosticCode)]"
            }
            return "The live view has not refreshed yet. [\(diagnosticCode)]"
        case .inactive:
            return "Showing recent saved changes. Open the main window to watch continuously."
        }
    }

    private func menuActivityRow(_ event: BridgeActivityResult.Event) -> some View {
        HStack(spacing: 9) {
            Image(systemName: eventIcon(event.kind))
                .foregroundStyle(Color.cortexTeal)
                .frame(width: 18)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(eventTitle(event.kind))
                    .font(.caption.weight(.medium))
                Text(SafeDisplay.fieldLabel(event.attribute))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            Text(event.occurredAt.cortexRelative)
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func actionLabel(_ title: String, systemImage: String) -> some View {
        Label(title, systemImage: systemImage)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
    }

    private func eventTitle(_ kind: String) -> String {
        switch kind {
        case "memory.corrected": "Memory corrected"
        case "memory.promoted": "Candidate promoted"
        case "memory.retracted": "Memory retracted"
        default: "Memory asserted"
        }
    }

    private func eventIcon(_ kind: String) -> String {
        switch kind {
        case "memory.corrected": "pencil"
        case "memory.promoted": "checkmark.seal"
        case "memory.retracted": "archivebox"
        default: "plus"
        }
    }

    private func runRefreshLoop() async {
        await store.refreshMenuBarSnapshot()
        guard refreshIntervalSeconds > 0 else { return }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(refreshIntervalSeconds))
            guard !Task.isCancelled else { return }
            await store.refreshMenuBarSnapshot()
        }
    }
}
