import SwiftUI

struct ContentView: View {
    @Bindable var store: AppStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isMainWindowVisible = false

    var body: some View {
        Group {
            if store.isPrivacyLocked {
                PrivacyLockedView(store: store)
            } else if store.connectionState == .offline || store.connectionState == .incompatible {
                ConnectionUnavailableView(store: store)
            } else {
                NavigationSplitView {
                    SidebarView(store: store)
                        .navigationSplitViewColumnWidth(min: 190, ideal: 218, max: 250)
                } detail: {
                    destinationView
                }
                .toolbar { toolbarContent }
            }
        }
        .tint(.cortexTeal)
        .overlay(alignment: .bottom) {
            if let notice = store.notice {
                NoticeView(notice: notice) { store.notice = nil }
                    .padding(.bottom, 18)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
            }
        }
        .onAppear {
            isMainWindowVisible = true
            updateLiveObservation()
        }
        .onDisappear {
            isMainWindowVisible = false
            updateLiveObservation()
        }
    }

    private func updateLiveObservation() {
        // A visible Cortex window must keep observing while the user works in
        // Codex, Terminal, or another side-by-side app. Keyboard focus is not
        // a visibility signal.
        store.setMainWindowObservationActive(isMainWindowVisible)
    }

    @ViewBuilder
    private var destinationView: some View {
        switch store.destination {
        case .home: HomeView(store: store)
        case .memories: MemoriesView(store: store)
        case .review: ReviewView(store: store)
        case .cleanup: CleanupView(store: store)
        case .sources: SourcesView(store: store)
        case .system: SystemView(store: store)
        case .privacy: PrivacyView(store: store)
        }
    }

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
        ToolbarItem(placement: .navigation) {
            Menu {
                ForEach(store.configuredSpaces, id: \.spaceHandle) { space in
                    Button {
                        Task { await store.switchSpace(to: space.spaceHandle) }
                    } label: {
                        if space.displayName == store.activeSpaceName {
                            Label(space.displayName, systemImage: "checkmark")
                        } else {
                            Text(space.displayName)
                        }
                    }
                }
            } label: {
                Label(store.activeSpaceName, systemImage: "person.crop.circle")
            }
            .help("Switch memory space")
        }

        ToolbarItemGroup(placement: .primaryAction) {
            HStack(spacing: 7) {
                StatusDot(status: store.connectionState.rawValue)
                Text(store.connectionState.label)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)

            Button {
                Task { await store.refreshCurrentDestination() }
            } label: {
                if store.isLoading {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .help("Refresh (⌘R)")
            .disabled(store.isLoading)

            if store.privacyLockEnabled {
                Button { store.lockPrivacy() } label: { Image(systemName: "lock") }
                    .help("Lock memory content")
            }
        }
    }
}

private struct NoticeView: View {
    let notice: AppNotice
    let dismiss: () -> Void

    private var tint: Color {
        switch notice.level {
        case .success: .cortexGreen
        case .information: .cortexTeal
        case .error: .cortexRed
        }
    }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: notice.level == .error ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(tint)
            Text(notice.message).font(.callout)
            Button(action: dismiss) { Image(systemName: "xmark") }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss message")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.thickMaterial, in: Capsule())
        .shadow(color: .black.opacity(0.14), radius: 16, y: 6)
        .accessibilityElement(children: .combine)
    }
}

private struct ConnectionUnavailableView: View {
    let store: AppStore

    var body: some View {
        ContentUnavailableView {
            Label(
                store.connectionState == .incompatible ? "Update required" : "Memory Cortex is offline",
                systemImage: "externaldrive.badge.exclamationmark"
            )
        } description: {
            VStack(spacing: 8) {
                Text(store.connectionMessage)
                Group {
                    if store.connectionState == .incompatible {
                        Text("This app and its memory engine use incompatible protocol versions. Reinstall or update Memory Cortex.app; changing the memory installation will not fix it.")
                    } else {
                        Text("Try Reconnect. If Memory Cortex remains offline, open the Engine tab in Settings. Recovery choices stay visible there while disconnected.")
                    }
                }
                .foregroundStyle(.secondary)
            }
        } actions: {
            if store.connectionState == .incompatible {
                SettingsLink { Text("Open Update Guidance…") }
            } else {
                HStack {
                    Button("Reconnect") { Task { await store.reconnect() } }
                        .buttonStyle(.borderedProminent)
                    SettingsLink { Text("Open Settings…") }
                }
            }
        }
    }
}
