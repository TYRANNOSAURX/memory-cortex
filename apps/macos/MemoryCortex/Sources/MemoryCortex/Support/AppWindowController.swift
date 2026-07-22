import AppKit

@MainActor
enum AppWindowController {
    static let mainWindowTitle = "Memory Cortex"
    static let mainWindowIdentifier = NSUserInterfaceItemIdentifier(
        "org.memorycortex.MemoryCortex.main-window"
    )
    private static var mainWindowOpener: (@MainActor () -> Void)?
    private static var pendingOpenRequest = false

    /// Retain SwiftUI's scene-level `openWindow` action outside the main
    /// window's view lifetime. A `Window` scene can release its `NSWindow`
    /// after the user closes it, so AppKit-only ordering is not sufficient for
    /// Dock reopens or activation requests from a duplicate launch.
    static func installMainWindowOpener(_ opener: @escaping @MainActor () -> Void) {
        mainWindowOpener = opener
        guard pendingOpenRequest else { return }
        pendingOpenRequest = false
        if let window = canonicalMainWindow(in: NSApp.windows) {
            present(window)
            return
        }
        opener()
        presentWhenAvailable(in: NSApp, attemptsRemaining: 12)
    }

    @discardableResult
    static func showMainWindow(in application: NSApplication = NSApp) -> Bool {
        application.setActivationPolicy(.regular)
        application.activate(ignoringOtherApps: true)

        if let window = canonicalMainWindow(in: application.windows) {
            pendingOpenRequest = false
            present(window)
            return true
        }

        guard let mainWindowOpener else {
            pendingOpenRequest = true
            return true
        }
        mainWindowOpener()

        // `openWindow` schedules scene creation. SwiftUI normally materializes
        // the window on the next update, but a short bounded retry also covers
        // a busy launch loop without ever blocking the main thread.
        presentWhenAvailable(in: application, attemptsRemaining: 12)
        return true
    }

    private static func presentWhenAvailable(
        in application: NSApplication,
        attemptsRemaining: Int
    ) {
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(25)) {
            if let window = canonicalMainWindow(in: application.windows) {
                present(window)
                return
            }
            guard attemptsRemaining > 1 else { return }
            presentWhenAvailable(
                in: application,
                attemptsRemaining: attemptsRemaining - 1
            )
        }
    }

    private static func present(_ window: NSWindow) {
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
    }

    /// Select only the canonical SwiftUI `Window("Memory Cortex", id: "main")`.
    /// Window titles are not identities: AppKit or localization can give a
    /// Settings window the app name too. The scene installs this explicit
    /// identifier through `MainWindowIdentityView`.
    static func canonicalMainWindow(in windows: [NSWindow]) -> NSWindow? {
        windows.first { window in
            window.identifier == mainWindowIdentifier
        }
    }

#if DEBUG
    static func resetMainWindowOpenerForTesting() {
        mainWindowOpener = nil
        pendingOpenRequest = false
    }
#endif
}
