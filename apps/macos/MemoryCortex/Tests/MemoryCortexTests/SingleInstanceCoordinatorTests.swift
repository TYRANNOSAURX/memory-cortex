import AppKit
import Combine
import Darwin
import Foundation
import XCTest
@testable import MemoryCortex

@MainActor
final class SingleInstanceCoordinatorTests: XCTestCase {
    func testFileLockAllowsExactlyOneOwnerAndCanBeReacquiredAfterRelease() throws {
        let lockURL = makeLockURL()
        defer { try? FileManager.default.removeItem(at: lockURL.deletingLastPathComponent()) }

        let first = try acquiredLock(from: SingleInstanceFileLock.acquire(at: lockURL))
        switch try SingleInstanceFileLock.acquire(at: lockURL) {
        case .busy:
            break
        case let .acquired(unexpected):
            unexpected.release()
            XCTFail("A second owner acquired the live GUI lock")
        }

        first.release()
        let replacement = try acquiredLock(from: SingleInstanceFileLock.acquire(at: lockURL))
        replacement.release()
    }

    func testStaleLockFileDoesNotBlockRelaunchAndPermissionsArePrivate() throws {
        let lockURL = makeLockURL()
        defer { try? FileManager.default.removeItem(at: lockURL.deletingLastPathComponent()) }
        try FileManager.default.createDirectory(
            at: lockURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        XCTAssertEqual(
            Darwin.chmod(lockURL.deletingLastPathComponent().path, mode_t(0o700)),
            0
        )
        try Data().write(to: lockURL)
        XCTAssertEqual(Darwin.chmod(lockURL.path, mode_t(0o600)), 0)

        let lock = try acquiredLock(from: SingleInstanceFileLock.acquire(at: lockURL))
        defer { lock.release() }

        let attributes = try FileManager.default.attributesOfItem(atPath: lockURL.path)
        let permissions = try XCTUnwrap(attributes[.posixPermissions] as? NSNumber).intValue
        XCTAssertEqual(permissions & 0o777, 0o600)
    }

    func testLockSetupFailureFailsClosed() throws {
        let root = secureTemporaryDirectory
            .appending(path: "MemoryCortexSingleInstanceTests-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let regularFile = root.appending(path: "not-a-directory")
        try Data("occupied".utf8).write(to: regularFile)

        XCTAssertThrowsError(
            try SingleInstanceFileLock.acquire(at: regularFile.appending(path: "gui-instance.lock"))
        )
    }

    func testDirectorySymlinkIsRejected() throws {
        let root = makeTestRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let actualDirectory = root.appending(path: "actual", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: actualDirectory, withIntermediateDirectories: false)
        let linkedDirectory = root.appending(path: "linked", directoryHint: .isDirectory)
        try FileManager.default.createSymbolicLink(
            at: linkedDirectory,
            withDestinationURL: actualDirectory
        )

        XCTAssertThrowsError(
            try SingleInstanceFileLock.acquire(
                at: linkedDirectory.appending(path: "gui-instance.lock")
            )
        )
    }

    func testLockFileSymlinkIsRejected() throws {
        let lockURL = makeLockURL()
        let root = lockURL.deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        XCTAssertEqual(Darwin.chmod(root.path, mode_t(0o700)), 0)
        let target = root.appending(path: "target")
        try Data().write(to: target)
        try FileManager.default.createSymbolicLink(at: lockURL, withDestinationURL: target)

        XCTAssertThrowsError(try SingleInstanceFileLock.acquire(at: lockURL))
    }

    func testLockDirectoryWithBroadPermissionsIsRejected() throws {
        let lockURL = makeLockURL()
        let directory = lockURL.deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        XCTAssertEqual(Darwin.chmod(directory.path, mode_t(0o755)), 0)

        XCTAssertThrowsError(try SingleInstanceFileLock.acquire(at: lockURL))
    }

    func testHardLinkedLockFileIsRejected() throws {
        let lockURL = makeLockURL()
        let directory = lockURL.deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        XCTAssertEqual(Darwin.chmod(directory.path, mode_t(0o700)), 0)
        let source = directory.appending(path: "source")
        try Data().write(to: source)
        XCTAssertEqual(Darwin.chmod(source.path, mode_t(0o600)), 0)
        XCTAssertEqual(Darwin.link(source.path, lockURL.path), 0)

        XCTAssertThrowsError(try SingleInstanceFileLock.acquire(at: lockURL))
    }

    func testMetadataValidatorRejectsMalformedOwnerTypeLinkCountAndMode() throws {
        let userID = Darwin.getuid()
        var validFile = stat()
        validFile.st_uid = userID
        validFile.st_mode = mode_t(S_IFREG) | mode_t(0o600)
        validFile.st_nlink = 1
        XCTAssertNoThrow(
            try SingleInstanceLockMetadataValidator.validateFile(
                validFile,
                expectedUserID: userID
            )
        )

        var wrongOwner = validFile
        wrongOwner.st_uid = userID &+ 1
        XCTAssertThrowsError(
            try SingleInstanceLockMetadataValidator.validateFile(
                wrongOwner,
                expectedUserID: userID
            )
        )

        var wrongType = validFile
        wrongType.st_mode = mode_t(S_IFIFO) | mode_t(0o600)
        XCTAssertThrowsError(
            try SingleInstanceLockMetadataValidator.validateFile(
                wrongType,
                expectedUserID: userID
            )
        )

        var wrongLinkCount = validFile
        wrongLinkCount.st_nlink = 2
        XCTAssertThrowsError(
            try SingleInstanceLockMetadataValidator.validateFile(
                wrongLinkCount,
                expectedUserID: userID
            )
        )

        var wrongMode = validFile
        wrongMode.st_mode = mode_t(S_IFREG) | mode_t(0o644)
        XCTAssertThrowsError(
            try SingleInstanceLockMetadataValidator.validateFile(
                wrongMode,
                expectedUserID: userID
            )
        )
    }

    func testDirectoryMetadataValidatorRejectsMalformedOwnerTypeLinkCountAndMode() throws {
        let userID = Darwin.getuid()
        var validDirectory = stat()
        validDirectory.st_uid = userID
        validDirectory.st_mode = mode_t(S_IFDIR) | mode_t(0o700)
        validDirectory.st_nlink = 1
        XCTAssertNoThrow(
            try SingleInstanceLockMetadataValidator.validateDirectory(
                validDirectory,
                expectedUserID: userID,
                isLockDirectory: true
            )
        )

        var wrongOwner = validDirectory
        wrongOwner.st_uid = userID &+ 1
        XCTAssertThrowsError(
            try SingleInstanceLockMetadataValidator.validateDirectory(
                wrongOwner,
                expectedUserID: userID,
                isLockDirectory: true
            )
        )

        var wrongType = validDirectory
        wrongType.st_mode = mode_t(S_IFREG) | mode_t(0o700)
        XCTAssertThrowsError(
            try SingleInstanceLockMetadataValidator.validateDirectory(
                wrongType,
                expectedUserID: userID,
                isLockDirectory: true
            )
        )

        var wrongLinkCount = validDirectory
        wrongLinkCount.st_nlink = 0
        XCTAssertThrowsError(
            try SingleInstanceLockMetadataValidator.validateDirectory(
                wrongLinkCount,
                expectedUserID: userID,
                isLockDirectory: true
            )
        )

        var wrongMode = validDirectory
        wrongMode.st_mode = mode_t(S_IFDIR) | mode_t(0o750)
        XCTAssertThrowsError(
            try SingleInstanceLockMetadataValidator.validateDirectory(
                wrongMode,
                expectedUserID: userID,
                isLockDirectory: true
            )
        )
    }

    func testActivationNotificationIsScopedByUserID() {
        let first = SingleInstanceCoordinator.activationNotification(for: 501)
        let same = SingleInstanceCoordinator.activationNotification(for: 501)
        let other = SingleInstanceCoordinator.activationNotification(for: 502)

        XCTAssertEqual(first, same)
        XCTAssertNotEqual(first, other)
        XCTAssertTrue(first.rawValue.hasSuffix("uid-501"))
    }

    func testDuplicateClaimActivatesPrimaryAndReturnsSecondary() async throws {
        let lockURL = makeLockURL()
        defer { try? FileManager.default.removeItem(at: lockURL.deletingLastPathComponent()) }
        let notification = Notification.Name(
            "org.memorycortex.MemoryCortex.tests.activate.\(UUID().uuidString)"
        )
        let primary = SingleInstanceCoordinator(
            lockURL: lockURL,
            activationNotification: notification
        )
        let duplicate = SingleInstanceCoordinator(
            lockURL: lockURL,
            activationNotification: notification
        )
        defer {
            duplicate.release()
            primary.release()
        }
        let activated = expectation(description: "primary activation requested")
        let resolved = expectation(description: "duplicate claim resolved")
        var resolvedClaim: SingleInstanceClaim?

        XCTAssertEqual(
            primary.claimPrimaryInstance(
                onActivationRequest: { activated.fulfill() },
                onPendingClaimResolved: { _ in XCTFail("The primary claim must resolve synchronously") }
            ),
            .primary
        )
        XCTAssertEqual(
            duplicate.claimPrimaryInstance(
                onActivationRequest: { XCTFail("A duplicate must never become the activation target") },
                onPendingClaimResolved: { claim in
                    resolvedClaim = claim
                    resolved.fulfill()
                }
            ),
            .pending
        )
        await fulfillment(of: [activated, resolved], timeout: 2)
        XCTAssertEqual(resolvedClaim, .secondary)
    }

    func testLaunchDuringShutdownWaitsForReleaseAndPromotesPendingProcess() async throws {
        let lockURL = makeLockURL()
        defer { try? FileManager.default.removeItem(at: lockURL.deletingLastPathComponent()) }
        let notification = Notification.Name(
            "org.memorycortex.MemoryCortex.tests.shutdown-handoff.\(UUID().uuidString)"
        )
        let primary = SingleInstanceCoordinator(
            lockURL: lockURL,
            activationNotification: notification,
            handoffTimeout: .seconds(2),
            retryInterval: .milliseconds(20)
        )
        let candidate = SingleInstanceCoordinator(
            lockURL: lockURL,
            activationNotification: notification,
            handoffTimeout: .seconds(2),
            retryInterval: .milliseconds(20)
        )
        defer {
            candidate.release()
            primary.release()
        }
        let resolved = expectation(description: "handoff candidate promoted")
        var resolvedClaim: SingleInstanceClaim?

        XCTAssertEqual(
            primary.claimPrimaryInstance(
                onActivationRequest: { XCTFail("A releasing owner must not reactivate") },
                onPendingClaimResolved: { _ in XCTFail("The primary claim must resolve synchronously") }
            ),
            .primary
        )
        primary.beginShutdown()
        XCTAssertEqual(
            candidate.claimPrimaryInstance(
                onActivationRequest: {},
                onPendingClaimResolved: { claim in
                    resolvedClaim = claim
                    resolved.fulfill()
                }
            ),
            .pending
        )

        try await Task.sleep(for: .milliseconds(100))
        primary.release()
        await fulfillment(of: [resolved], timeout: 2)
        XCTAssertEqual(resolvedClaim, .primary)
    }

    func testPendingProcessRecoversLockWhenOwnerDisappearsWithoutAcknowledging() async throws {
        let lockURL = makeLockURL()
        defer { try? FileManager.default.removeItem(at: lockURL.deletingLastPathComponent()) }
        let orphanedOwner = try acquiredLock(from: SingleInstanceFileLock.acquire(at: lockURL))
        let candidate = SingleInstanceCoordinator(
            lockURL: lockURL,
            activationNotification: Notification.Name(
                "org.memorycortex.MemoryCortex.tests.crash-handoff.\(UUID().uuidString)"
            ),
            handoffTimeout: .seconds(2),
            retryInterval: .milliseconds(20)
        )
        defer { candidate.release() }
        let resolved = expectation(description: "orphaned lock recovered")
        var resolvedClaim: SingleInstanceClaim?

        XCTAssertEqual(
            candidate.claimPrimaryInstance(
                onActivationRequest: {},
                onPendingClaimResolved: { claim in
                    resolvedClaim = claim
                    resolved.fulfill()
                }
            ),
            .pending
        )

        try await Task.sleep(for: .milliseconds(100))
        orphanedOwner.release()
        await fulfillment(of: [resolved], timeout: 2)
        XCTAssertEqual(resolvedClaim, .primary)
    }

    func testOperatingSystemReleasesLockAfterOwnerProcessIsKilled() async throws {
        let python = "/usr/bin/python3"
        guard FileManager.default.isExecutableFile(atPath: python) else {
            throw XCTSkip("The process-level crash recovery test requires /usr/bin/python3")
        }
        let lockURL = makeLockURL()
        defer { try? FileManager.default.removeItem(at: lockURL.deletingLastPathComponent()) }
        let seed = try acquiredLock(from: SingleInstanceFileLock.acquire(at: lockURL))
        seed.release()

        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: python)
        process.arguments = [
            "-c",
            "import fcntl,sys,time; f=open(sys.argv[1],'r+'); fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); time.sleep(30)",
            lockURL.path,
        ]
        process.standardOutput = output
        try process.run()
        let ready = output.fileHandleForReading.availableData
        XCTAssertEqual(String(decoding: ready, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines), "ready")

        switch try SingleInstanceFileLock.acquire(at: lockURL) {
        case .busy:
            break
        case let .acquired(unexpected):
            unexpected.release()
            XCTFail("The parent acquired a lock held by the child process")
        }

        let exited = expectation(description: "lock owner process exited")
        process.terminationHandler = { _ in exited.fulfill() }
        XCTAssertEqual(Darwin.kill(process.processIdentifier, SIGKILL), 0)
        await fulfillment(of: [exited], timeout: 2)

        let recovered = try acquiredLock(from: SingleInstanceFileLock.acquire(at: lockURL))
        recovered.release()
    }

    func testDelegateTerminatesDuplicateBeforeLaunch() {
        let singleInstance = StubSingleInstanceCoordinator(claim: .secondary)
        let delegate = MemoryCortexAppDelegate(
            shutdownCoordinator: StubShutdownCoordinator(),
            singleInstanceCoordinator: singleInstance
        )
        var terminationRequests = 0

        XCTAssertFalse(delegate.prepareForLaunch { terminationRequests += 1 })
        XCTAssertEqual(terminationRequests, 1)
    }

    func testDelegateKeepsHandoffHeadlessUntilPendingClaimIsPromoted() {
        _ = NSApplication.shared
        AppWindowController.resetMainWindowOpenerForTesting()
        defer { AppWindowController.resetMainWindowOpenerForTesting() }
        let singleInstance = StubSingleInstanceCoordinator(claim: .pending)
        let launchState = AppLaunchState()
        let delegate = MemoryCortexAppDelegate(
            shutdownCoordinator: StubShutdownCoordinator(),
            singleInstanceCoordinator: singleInstance,
            launchState: launchState
        )
        var observedReadiness: [Bool] = []
        let observation = launchState.$primaryLaunchReady.sink {
            observedReadiness.append($0)
        }
        var terminationRequests = 0

        XCTAssertTrue(delegate.prepareForLaunch { terminationRequests += 1 })
        XCTAssertFalse(delegate.primaryLaunchReady)
        XCTAssertEqual(observedReadiness, [false])
        XCTAssertEqual(terminationRequests, 0)

        singleInstance.resolvePending(with: .primary)
        XCTAssertTrue(delegate.primaryLaunchReady)
        XCTAssertEqual(observedReadiness, [false, true])
        XCTAssertEqual(terminationRequests, 0)
        withExtendedLifetime(observation) {}
    }

    func testNormalTerminationKeepsPrimaryLockUntilApplicationWillTerminate() async {
        let shutdown = StubShutdownCoordinator()
        let singleInstance = StubSingleInstanceCoordinator(claim: .primary)
        let delegate = MemoryCortexAppDelegate(
            shutdownCoordinator: shutdown,
            singleInstanceCoordinator: singleInstance
        )
        XCTAssertTrue(delegate.prepareForLaunch {})
        let replied = expectation(description: "termination reply")

        XCTAssertEqual(delegate.beginTermination { allowed in
            XCTAssertTrue(allowed)
            replied.fulfill()
        }, .terminateLater)
        await fulfillment(of: [replied], timeout: 1)
        let shutdownCount = await shutdown.count
        XCTAssertEqual(shutdownCount, 1)
        XCTAssertEqual(singleInstance.releaseCount, 0)

        delegate.applicationWillTerminate(
            Notification(name: NSApplication.willTerminateNotification)
        )
        XCTAssertEqual(singleInstance.releaseCount, 1)
    }

    func testDockReopenRequestsCanonicalMainWindow() {
        let delegate = MemoryCortexAppDelegate(
            shutdownCoordinator: StubShutdownCoordinator(),
            singleInstanceCoordinator: StubSingleInstanceCoordinator(claim: .primary)
        )
        var presentations = 0

        XCTAssertTrue(delegate.handleReopen { presentations += 1 })
        XCTAssertEqual(presentations, 1)
    }

    func testCanonicalWindowSelectionNeverFallsBackToSettings() {
        let main = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 500, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        main.title = AppWindowController.mainWindowTitle
        main.identifier = AppWindowController.mainWindowIdentifier
        let settings = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        // Give Settings the same title to prove title matching cannot select it.
        settings.title = AppWindowController.mainWindowTitle

        XCTAssertTrue(AppWindowController.canonicalMainWindow(in: [settings, main]) === main)
        XCTAssertNil(AppWindowController.canonicalMainWindow(in: [settings]))
    }

    func testReleasedCanonicalWindowUsesSwiftUIOpenWindowFallback() {
        AppWindowController.resetMainWindowOpenerForTesting()
        defer { AppWindowController.resetMainWindowOpenerForTesting() }
        var openRequests = 0
        AppWindowController.installMainWindowOpener { openRequests += 1 }

        XCTAssertTrue(AppWindowController.showMainWindow(in: NSApplication.shared))
        XCTAssertEqual(openRequests, 1)
    }

    func testActivationBeforeSceneRegistrationIsDeliveredWhenOpenerAppears() {
        AppWindowController.resetMainWindowOpenerForTesting()
        defer { AppWindowController.resetMainWindowOpenerForTesting() }
        var openRequests = 0

        XCTAssertTrue(AppWindowController.showMainWindow(in: NSApplication.shared))
        XCTAssertEqual(openRequests, 0)

        AppWindowController.installMainWindowOpener { openRequests += 1 }
        XCTAssertEqual(openRequests, 1)
    }

    private func makeLockURL() -> URL {
        secureTemporaryDirectory
            .appending(path: "MemoryCortexSingleInstanceTests-\(UUID().uuidString)", directoryHint: .isDirectory)
            .appending(path: "gui-instance.lock", directoryHint: .notDirectory)
    }

    private var secureTemporaryDirectory: URL {
        let temporaryPath = FileManager.default.temporaryDirectory.path
        let resolvedPath = temporaryPath.withCString { path -> String? in
            guard let canonicalPath = Darwin.realpath(path, nil) else { return nil }
            defer { Darwin.free(canonicalPath) }
            return String(cString: canonicalPath)
        }
        return URL(
            fileURLWithPath: resolvedPath ?? temporaryPath,
            isDirectory: true
        )
    }

    private func makeTestRoot() -> URL {
        secureTemporaryDirectory
            .appending(path: "MemoryCortexSingleInstanceTests-\(UUID().uuidString)", directoryHint: .isDirectory)
    }

    private func acquiredLock(
        from result: SingleInstanceFileLockAcquisition,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws -> SingleInstanceFileLock {
        switch result {
        case let .acquired(lock):
            return lock
        case .busy:
            XCTFail("Expected the GUI lock to be available", file: file, line: line)
            throw CocoaError(.fileReadUnknown)
        }
    }
}

@MainActor
private final class StubSingleInstanceCoordinator: AppSingleInstanceCoordinating {
    let claim: SingleInstanceClaim
    private(set) var releaseCount = 0
    private(set) var beginShutdownCount = 0
    private var pendingResolution: (@MainActor (SingleInstanceClaim) -> Void)?

    init(claim: SingleInstanceClaim) {
        self.claim = claim
    }

    func claimPrimaryInstance(
        onActivationRequest: @escaping @MainActor () -> Void,
        onPendingClaimResolved: @escaping @MainActor (SingleInstanceClaim) -> Void
    ) -> SingleInstanceClaim {
        pendingResolution = onPendingClaimResolved
        return claim
    }

    func beginShutdown() {
        beginShutdownCount += 1
    }

    func release() {
        releaseCount += 1
    }

    func resolvePending(with claim: SingleInstanceClaim) {
        pendingResolution?(claim)
    }
}

private actor StubShutdownCoordinator: AppShutdownCoordinating {
    private(set) var count = 0

    func shutdown() async {
        count += 1
    }
}
