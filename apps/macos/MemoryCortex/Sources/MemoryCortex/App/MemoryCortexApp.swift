import AppKit
import SwiftUI

@MainActor
final class AppLaunchState: ObservableObject {
    static let shared = AppLaunchState()

    @Published private(set) var primaryLaunchReady = false

    func markPrimaryLaunchReady() {
        primaryLaunchReady = true
    }
}

@MainActor
final class MemoryCortexAppDelegate: NSObject, NSApplicationDelegate {
    private let shutdownCoordinator: any AppShutdownCoordinating
    private let singleInstanceCoordinator: any AppSingleInstanceCoordinating
    private let launchState: AppLaunchState
    private var terminationInProgress = false
    private var launchMustTerminate = false
    private var primaryClaimAcquired = false
    private var pendingTerminationAction: (@MainActor () -> Void)?

    var primaryLaunchReady: Bool {
        launchState.primaryLaunchReady
    }

    override convenience init() {
        self.init(
            shutdownCoordinator: AppTerminationCoordinator.shared,
            singleInstanceCoordinator: SingleInstanceCoordinator.shared,
            launchState: .shared
        )
    }

    init(
        shutdownCoordinator: any AppShutdownCoordinating,
        singleInstanceCoordinator: any AppSingleInstanceCoordinating = SingleInstanceCoordinator.shared,
        launchState: AppLaunchState = AppLaunchState()
    ) {
        self.shutdownCoordinator = shutdownCoordinator
        self.singleInstanceCoordinator = singleInstanceCoordinator
        self.launchState = launchState
        super.init()
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        guard prepareForLaunch(terminateDuplicate: { NSApp.terminate(nil) }) else { return }
        AppearancePreference.apply(UserDefaults.standard.string(forKey: "appearanceMode") ?? "system")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard !launchMustTerminate else { return }
        guard primaryClaimAcquired else {
            NSApp.windows.forEach { $0.orderOut(nil) }
            return
        }

        // `applicationWillFinishLaunching` can run while SwiftUI is mounting
        // the Scene graph. Publish on the following actor turn so a normal
        // primary launch cannot mutate observable state inside a view update.
        Task { @MainActor [weak self] in
            await Task.yield()
            self?.completePrimaryLaunch()
        }
    }

    func applicationShouldHandleReopen(
        _ sender: NSApplication,
        hasVisibleWindows flag: Bool
    ) -> Bool {
        handleReopen {
            AppWindowController.showMainWindow(in: sender)
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if launchMustTerminate {
            singleInstanceCoordinator.release()
            return .terminateNow
        }
        singleInstanceCoordinator.beginShutdown()
        return beginTermination { shouldTerminate in
            sender.reply(toApplicationShouldTerminate: shouldTerminate)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        singleInstanceCoordinator.release()
    }

    /// Test seam for the launch gate. An active-owner duplicate exits after an
    /// acknowledged activation; a shutdown handoff remains headless until it
    /// either acquires the lock or exits.
    @discardableResult
    func prepareForLaunch(terminateDuplicate: @escaping @MainActor () -> Void) -> Bool {
        pendingTerminationAction = terminateDuplicate
        let claim = singleInstanceCoordinator.claimPrimaryInstance(
            onActivationRequest: { AppWindowController.showMainWindow() },
            onPendingClaimResolved: { [weak self] resolvedClaim in
                self?.resolvePendingLaunch(resolvedClaim)
            }
        )
        switch claim {
        case .primary:
            primaryClaimAcquired = true
            pendingTerminationAction = nil
            return true
        case .pending:
            // Keep a handoff candidate headless while it asynchronously waits
            // for a terminating/crashed owner to release the lock.
            NSApp.setActivationPolicy(.prohibited)
            return true
        case .secondary:
            launchMustTerminate = true
            pendingTerminationAction = nil
            terminateDuplicate()
            return false
        case let .unavailable(reason):
            launchMustTerminate = true
            pendingTerminationAction = nil
            NSLog("Memory Cortex could not enforce its single-instance lock: %@", reason)
            terminateDuplicate()
            return false
        }
    }

    private func resolvePendingLaunch(_ claim: SingleInstanceClaim) {
        guard !launchMustTerminate, !primaryLaunchReady else { return }
        switch claim {
        case .primary:
            primaryClaimAcquired = true
            pendingTerminationAction = nil
            completePrimaryLaunch()
        case .secondary:
            launchMustTerminate = true
            let terminate = pendingTerminationAction
            pendingTerminationAction = nil
            terminate?()
        case let .unavailable(reason):
            launchMustTerminate = true
            let terminate = pendingTerminationAction
            pendingTerminationAction = nil
            NSLog("Memory Cortex could not complete its single-instance handoff: %@", reason)
            terminate?()
        case .pending:
            break
        }
    }

    private func completePrimaryLaunch() {
        guard primaryClaimAcquired,
              !launchMustTerminate,
              !terminationInProgress,
              !primaryLaunchReady
        else { return }
        launchState.markPrimaryLaunchReady()
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        AppWindowController.showMainWindow()
    }

    /// Test seam for Dock reopens. Reopen always targets the canonical main
    /// window, including when that window is hidden or miniaturized.
    func handleReopen(showMainWindow: @escaping @MainActor () -> Void) -> Bool {
        showMainWindow()
        return true
    }

    /// Test seam for the asynchronous AppKit termination handshake.
    func beginTermination(reply: @escaping @MainActor (Bool) -> Void) -> NSApplication.TerminateReply {
        guard !terminationInProgress else { return .terminateLater }
        terminationInProgress = true
        Task { @MainActor [shutdownCoordinator] in
            await shutdownCoordinator.shutdown()
            reply(true)
        }
        return .terminateLater
    }
}

@main
@MainActor
struct MemoryCortexApp: App {
    @NSApplicationDelegateAdaptor(MemoryCortexAppDelegate.self) private var appDelegate
    @StateObject private var launchState = AppLaunchState.shared
    @State private var store: AppStore
    @State private var installations: LocalInstallationCatalog

    init() {
#if DEBUG
        if ProcessInfo.processInfo.environment["MEMORY_CORTEX_SYNTHETIC_PREVIEW"] == "1" {
            let bridge = MockCortexBridgeClient()
            let defaults = UserDefaults(suiteName: "MemoryCortexSyntheticPreview") ?? .standard
            let stateDirectory = FileManager.default.temporaryDirectory
                .appending(path: "memory-cortex-synthetic-preview", directoryHint: .isDirectory)
            _store = State(initialValue: AppStore(
                bridge: bridge,
                authenticator: ImmediatePrivacyAuthenticator(),
                defaults: defaults
            ))
            _installations = State(initialValue: LocalInstallationCatalog(stateDirectory: stateDirectory))
            AppTerminationCoordinator.shared.register(bridge)
            return
        }
#endif
        let bridge = AppComposition.productionBridge()
        _store = State(initialValue: AppStore(bridge: bridge))
        _installations = State(initialValue: LocalInstallationCatalog())
        AppTerminationCoordinator.shared.register(bridge)
    }

    var body: some Scene {
        // The app has one shared store and one live-observation lifecycle, so
        // expose one canonical main window rather than duplicate windows that
        // could fight over visibility state.
        Window("Memory Cortex", id: "main") {
            Group {
                if launchState.primaryLaunchReady {
                    ContentView(store: store)
                } else {
                    Color.clear
                }
            }
            .frame(minWidth: 980, minHeight: 680)
            .background(MainWindowSceneBridge())
            .task(id: launchState.primaryLaunchReady) {
                guard launchState.primaryLaunchReady else { return }
                await store.start()
            }
        }
        .defaultSize(width: 1_330, height: 860)
        .commands { CortexCommands(store: store) }

        MenuBarExtra {
            if launchState.primaryLaunchReady {
                MenuBarPopoverView(store: store, installations: installations)
                    .task { await store.start() }
            }
        } label: {
            if launchState.primaryLaunchReady {
                Image(systemName: store.connectionState == .connected ? "square.stack.3d.up.fill" : "square.stack.3d.up.slash")
                    .accessibilityLabel("Memory Cortex, \(store.connectionState.label)")
            } else {
                EmptyView()
            }
        }
        .menuBarExtraStyle(.window)

        Settings {
            if launchState.primaryLaunchReady {
                SettingsView(store: store, installations: installations)
            }
        }
    }
}

/// A zero-size AppKit bridge gives the canonical SwiftUI scene a stable
/// identity. Reopen requests can then never confuse Settings with the main
/// application window based on titles or z-order.
private struct MainWindowIdentityView: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        MainWindowIdentityNSView()
    }

    func updateNSView(_ nsView: NSView, context: Context) {}
}

/// Binds the canonical scene identity and retains SwiftUI's `openWindow`
/// action so the scene can be recreated after its last `NSWindow` is closed.
private struct MainWindowSceneBridge: View {
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        MainWindowIdentityView()
            .onAppear {
                AppWindowController.installMainWindowOpener {
                    openWindow(id: "main")
                }
            }
    }
}

@MainActor
private final class MainWindowIdentityNSView: NSView {
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        window?.identifier = AppWindowController.mainWindowIdentifier
        if let delegate = NSApp.delegate as? MemoryCortexAppDelegate,
           !delegate.primaryLaunchReady
        {
            window?.orderOut(nil)
        }
    }
}

struct CortexCommands: Commands {
    let store: AppStore

    var body: some Commands {
        CommandMenu("Cortex") {
            ForEach(Array(AppDestination.allCases.enumerated()), id: \.element.id) { index, destination in
                Button(destination.title) { navigate(destination) }
                    .keyboardShortcut(KeyEquivalent(Character(String(index + 1))), modifiers: .command)
            }

            Divider()

            Button("Refresh") {
                Task { await store.refreshCurrentDestination() }
            }
            .keyboardShortcut("r", modifiers: .command)

            Button("Open Main Window") {
                AppWindowController.showMainWindow()
            }
            .keyboardShortcut("o", modifiers: [.command, .option])

            if store.privacyLockEnabled {
                Button("Lock Memory Content") { store.lockPrivacy() }
                    .keyboardShortcut("l", modifiers: [.command, .control])
                    .disabled(store.isPrivacyLocked)
            }
        }
    }

    private func navigate(_ destination: AppDestination) {
        AppWindowController.showMainWindow()
        Task { await store.selectDestination(destination) }
    }
}
