import Darwin
import Foundation

enum SingleInstanceClaim: Equatable {
    case primary
    case pending
    case secondary
    case unavailable(String)
}

@MainActor
protocol AppSingleInstanceCoordinating: AnyObject {
    func claimPrimaryInstance(
        onActivationRequest: @escaping @MainActor () -> Void,
        onPendingClaimResolved: @escaping @MainActor (SingleInstanceClaim) -> Void
    ) -> SingleInstanceClaim
    func beginShutdown()
    func release()
}

/// Enforces one Memory Cortex GUI process for the current macOS user.
///
/// Launch Services honors `LSMultipleInstancesProhibited` for normal `.app`
/// launches, but it is bypassed when the SwiftPM executable is invoked
/// directly. This coordinator closes that gap with a user-scoped advisory
/// lock. A duplicate process asks the lock owner to reveal its existing window
/// through an acknowledged distributed notification. If that owner is already
/// shutting down (or crashes without acknowledging), the headless candidate
/// retries for a bounded interval and takes ownership after lock release.
@MainActor
final class SingleInstanceCoordinator: AppSingleInstanceCoordinating {
    static let shared = SingleInstanceCoordinator()

    static func activationNotification(for userID: uid_t) -> Notification.Name {
        Notification.Name(
            "org.memorycortex.MemoryCortex.activate-primary-instance.uid-\(userID)"
        )
    }

    static func acknowledgementNotification(for activationNotification: Notification.Name) -> Notification.Name {
        Notification.Name("\(activationNotification.rawValue).acknowledgement")
    }

    private enum OwnerState {
        case active
        case releasing
    }

    private enum Acknowledgement: String {
        case accepted
        case releasing
    }

    private enum MessageKey {
        static let requestID = "request-id"
        static let acknowledgement = "acknowledgement"
    }

    private let lockURL: URL
    private let activationNotification: Notification.Name
    private let acknowledgementNotification: Notification.Name
    private let notificationCenter: DistributedNotificationCenter
    private let handoffTimeout: Duration
    private let retryInterval: Duration
    private var activationObserver: NSObjectProtocol?
    private var acknowledgementObserver: NSObjectProtocol?
    private var activationHandler: (@MainActor () -> Void)?
    private var pendingResolutionHandler: (@MainActor (SingleInstanceClaim) -> Void)?
    private var pendingRequestID: String?
    private var pendingHandoffTask: Task<Void, Never>?
    private var fileLock: SingleInstanceFileLock?
    private var ownerState: OwnerState = .active

    init(
        lockURL: URL = SingleInstanceFileLock.defaultLockURL(),
        activationNotification: Notification.Name? = nil,
        notificationCenter: DistributedNotificationCenter = .default(),
        handoffTimeout: Duration = .seconds(4),
        retryInterval: Duration = .milliseconds(75)
    ) {
        self.lockURL = lockURL
        let resolvedActivationNotification = activationNotification
            ?? SingleInstanceCoordinator.activationNotification(for: Darwin.getuid())
        self.activationNotification = resolvedActivationNotification
        self.acknowledgementNotification = SingleInstanceCoordinator.acknowledgementNotification(
            for: resolvedActivationNotification
        )
        self.notificationCenter = notificationCenter
        self.handoffTimeout = handoffTimeout
        self.retryInterval = retryInterval
    }

    func claimPrimaryInstance(
        onActivationRequest: @escaping @MainActor () -> Void,
        onPendingClaimResolved: @escaping @MainActor (SingleInstanceClaim) -> Void
    ) -> SingleInstanceClaim {
        if fileLock != nil {
            activationHandler = onActivationRequest
            pendingResolutionHandler = nil
            return .primary
        }
        if pendingHandoffTask != nil {
            activationHandler = onActivationRequest
            pendingResolutionHandler = onPendingClaimResolved
            return .pending
        }

        activationHandler = onActivationRequest
        pendingResolutionHandler = onPendingClaimResolved

        do {
            switch try SingleInstanceFileLock.acquire(at: lockURL) {
            case let .acquired(lock):
                fileLock = lock
                ownerState = .active
                pendingResolutionHandler = nil
                installActivationObserverIfNeeded()
                return .primary
            case .busy:
                beginPendingHandoff()
                return .pending
            }
        } catch {
            clearPendingHandoff()
            return .unavailable(error.localizedDescription)
        }
    }

    /// Mark the owner as releasing before asynchronous bridge shutdown starts.
    /// A duplicate launch is then acknowledged as a handoff candidate instead
    /// of being told to exit after merely activating a process that is about
    /// to disappear.
    func beginShutdown() {
        guard fileLock != nil else { return }
        ownerState = .releasing
    }

    func release() {
        pendingHandoffTask?.cancel()
        pendingHandoffTask = nil
        fileLock?.release()
        fileLock = nil
        ownerState = .active
        activationHandler = nil
        pendingResolutionHandler = nil
        pendingRequestID = nil
        removeAcknowledgementObserver()
        removeActivationObserver()
    }

    private func beginPendingHandoff() {
        removeActivationObserver()
        let requestID = UUID().uuidString
        pendingRequestID = requestID
        installAcknowledgementObserverIfNeeded()

        // All waits are suspending waits. The only work performed on the main
        // actor is a non-blocking lock attempt, so AppKit's launch loop remains
        // responsive while this headless candidate waits for lock release.
        pendingHandoffTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let clock = ContinuousClock()
            let deadline = clock.now.advanced(by: handoffTimeout)
            while !Task.isCancelled, clock.now < deadline {
                do {
                    switch try SingleInstanceFileLock.acquire(at: lockURL) {
                    case let .acquired(lock):
                        fileLock = lock
                        ownerState = .active
                        installActivationObserverIfNeeded()
                        finishPendingHandoff(with: .primary)
                        return
                    case .busy:
                        break
                    }
                } catch {
                    finishPendingHandoff(with: .unavailable(error.localizedDescription))
                    return
                }

                do {
                    try await Task.sleep(for: retryInterval)
                } catch {
                    return
                }
            }

            if !Task.isCancelled {
                // The owner is still alive after the bounded handoff window.
                // It remains authoritative, so this candidate exits.
                finishPendingHandoff(with: .secondary)
            }
        }

        // Start the retry before posting. Distributed notifications normally
        // arrive asynchronously, but this ordering also makes an immediate
        // acknowledgement safe in deterministic tests.
        notificationCenter.postNotificationName(
            activationNotification,
            object: nil,
            userInfo: [MessageKey.requestID: requestID],
            deliverImmediately: true
        )
    }

    private func installActivationObserverIfNeeded() {
        guard activationObserver == nil else { return }
        activationObserver = notificationCenter.addObserver(
            forName: activationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let requestID = notification.userInfo?[MessageKey.requestID] as? String
            Task { @MainActor [weak self] in
                guard let self, self.fileLock != nil else { return }
                let acknowledgement: Acknowledgement
                switch self.ownerState {
                case .active:
                    self.activationHandler?()
                    acknowledgement = .accepted
                case .releasing:
                    acknowledgement = .releasing
                }
                guard let requestID else { return }
                self.notificationCenter.postNotificationName(
                    self.acknowledgementNotification,
                    object: nil,
                    userInfo: [
                        MessageKey.requestID: requestID,
                        MessageKey.acknowledgement: acknowledgement.rawValue,
                    ],
                    deliverImmediately: true
                )
            }
        }
    }

    private func installAcknowledgementObserverIfNeeded() {
        guard acknowledgementObserver == nil else { return }
        acknowledgementObserver = notificationCenter.addObserver(
            forName: acknowledgementNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let requestID = notification.userInfo?[MessageKey.requestID] as? String
            let rawAcknowledgement = notification.userInfo?[MessageKey.acknowledgement] as? String
            Task { @MainActor [weak self] in
                guard let self,
                      requestID == self.pendingRequestID,
                      let rawAcknowledgement,
                      let acknowledgement = Acknowledgement(rawValue: rawAcknowledgement)
                else { return }

                switch acknowledgement {
                case .accepted:
                    self.finishPendingHandoff(with: .secondary)
                case .releasing:
                    // The bounded retry task remains alive and will promote
                    // this process as soon as the old owner releases the lock.
                    break
                }
            }
        }
    }

    private func finishPendingHandoff(with claim: SingleInstanceClaim) {
        let handler = pendingResolutionHandler
        pendingResolutionHandler = nil
        pendingRequestID = nil
        pendingHandoffTask?.cancel()
        pendingHandoffTask = nil
        removeAcknowledgementObserver()
        if claim != .primary {
            activationHandler = nil
        }
        handler?(claim)
    }

    private func clearPendingHandoff() {
        pendingHandoffTask?.cancel()
        pendingHandoffTask = nil
        pendingRequestID = nil
        pendingResolutionHandler = nil
        activationHandler = nil
        removeAcknowledgementObserver()
        removeActivationObserver()
    }

    private func removeActivationObserver() {
        guard let activationObserver else { return }
        notificationCenter.removeObserver(activationObserver)
        self.activationObserver = nil
    }

    private func removeAcknowledgementObserver() {
        guard let acknowledgementObserver else { return }
        notificationCenter.removeObserver(acknowledgementObserver)
        self.acknowledgementObserver = nil
    }
}

enum SingleInstanceFileLockAcquisition {
    case acquired(SingleInstanceFileLock)
    case busy
}

struct SingleInstanceLockSecurityError: LocalizedError {
    let message: String

    var errorDescription: String? { message }
}

enum SingleInstanceLockMetadataValidator {
    static func validateDirectory(
        _ metadata: stat,
        expectedUserID: uid_t,
        isLockDirectory: Bool
    ) throws {
        guard metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR) else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock path contains a non-directory component.")
        }
        guard metadata.st_nlink > 0 else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock directory has an invalid link count.")
        }

        if isLockDirectory {
            guard metadata.st_uid == expectedUserID else {
                throw SingleInstanceLockSecurityError(message: "The GUI lock directory is not owned by the current user.")
            }
        } else {
            guard metadata.st_uid == 0 || metadata.st_uid == expectedUserID else {
                throw SingleInstanceLockSecurityError(message: "The GUI lock path has an unexpected owner.")
            }
        }

        let permissions = metadata.st_mode & mode_t(0o777)
        guard permissions & mode_t(S_IWGRP | S_IWOTH) == 0 else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock path is writable by another user.")
        }
        if isLockDirectory, permissions != mode_t(0o700) {
            throw SingleInstanceLockSecurityError(message: "The GUI lock directory permissions must be 0700.")
        }
    }

    static func validateFile(_ metadata: stat, expectedUserID: uid_t) throws {
        guard metadata.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock is not a regular file.")
        }
        guard metadata.st_uid == expectedUserID else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock is not owned by the current user.")
        }
        guard metadata.st_nlink == 1 else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock must have exactly one filesystem link.")
        }
        guard metadata.st_mode & mode_t(0o777) == mode_t(0o600) else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock permissions must be 0600.")
        }
    }
}

final class SingleInstanceFileLock {
    private var descriptor: Int32

    private init(descriptor: Int32) {
        self.descriptor = descriptor
    }

    deinit {
        release()
    }

    static func defaultLockURL(fileManager: FileManager = .default) -> URL {
        let applicationSupport = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return applicationSupport
            .appending(path: "Memory Cortex", directoryHint: .isDirectory)
            .appending(path: "Runtime", directoryHint: .isDirectory)
            .appending(path: "gui-instance.lock", directoryHint: .notDirectory)
    }

    static func acquire(at lockURL: URL) throws -> SingleInstanceFileLockAcquisition {
        let expectedUserID = Darwin.getuid()
        let path = try securePathComponents(for: lockURL)
        let directoryDescriptor = try openSecureDirectory(
            components: path.directories,
            expectedUserID: expectedUserID
        )
        defer { _ = Darwin.close(directoryDescriptor) }

        try validateExistingLockFile(
            named: path.fileName,
            in: directoryDescriptor,
            expectedUserID: expectedUserID
        )

        let descriptor = path.fileName.withCString { fileName in
            Darwin.openat(
                directoryDescriptor,
                fileName,
                O_CREAT | O_RDWR | O_CLOEXEC | O_EXLOCK | O_NONBLOCK | O_NOFOLLOW,
                S_IRUSR | S_IWUSR
            )
        }
        guard descriptor >= 0 else {
            let lockError = errno
            if lockError == EWOULDBLOCK || lockError == EAGAIN {
                return .busy
            }
            throw POSIXError(POSIXErrorCode(rawValue: lockError) ?? .EIO)
        }

        do {
            var descriptorMetadata = stat()
            guard Darwin.fstat(descriptor, &descriptorMetadata) == 0 else {
                throw currentPOSIXError()
            }
            try SingleInstanceLockMetadataValidator.validateFile(
                descriptorMetadata,
                expectedUserID: expectedUserID
            )

            // Confirm the directory entry still names the exact inode that was
            // opened. This closes the rename/swap window between creation and
            // metadata validation.
            var pathMetadata = stat()
            let pathStatus = path.fileName.withCString { fileName in
                Darwin.fstatat(
                    directoryDescriptor,
                    fileName,
                    &pathMetadata,
                    AT_SYMLINK_NOFOLLOW
                )
            }
            guard pathStatus == 0 else {
                throw currentPOSIXError()
            }
            try SingleInstanceLockMetadataValidator.validateFile(
                pathMetadata,
                expectedUserID: expectedUserID
            )
            guard descriptorMetadata.st_dev == pathMetadata.st_dev,
                  descriptorMetadata.st_ino == pathMetadata.st_ino else {
                throw SingleInstanceLockSecurityError(
                    message: "The GUI lock changed while it was being opened."
                )
            }
        } catch {
            _ = Darwin.close(descriptor)
            throw error
        }

        return .acquired(SingleInstanceFileLock(descriptor: descriptor))
    }

    private static func securePathComponents(for lockURL: URL) throws -> (
        directories: ArraySlice<String>,
        fileName: String
    ) {
        guard lockURL.isFileURL, lockURL.path.hasPrefix("/") else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock path must be an absolute file URL.")
        }

        let components = lockURL.pathComponents
        guard components.first == "/", components.count >= 2,
              let fileName = components.last,
              fileName != ".", fileName != "..", !fileName.isEmpty else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock path is invalid.")
        }
        guard components.dropFirst().allSatisfy({ $0 != "." && $0 != ".." && !$0.isEmpty }) else {
            throw SingleInstanceLockSecurityError(message: "The GUI lock path cannot contain traversal components.")
        }

        return (components.dropFirst().dropLast(), fileName)
    }

    private static func openSecureDirectory(
        components: ArraySlice<String>,
        expectedUserID: uid_t
    ) throws -> Int32 {
        var currentDescriptor = Darwin.open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        guard currentDescriptor >= 0 else { throw currentPOSIXError() }

        do {
            try validateDirectoryDescriptor(
                currentDescriptor,
                expectedUserID: expectedUserID,
                isLockDirectory: components.isEmpty
            )

            for (index, component) in components.enumerated() {
                var nextDescriptor = component.withCString { name in
                    Darwin.openat(
                        currentDescriptor,
                        name,
                        O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW
                    )
                }
                if nextDescriptor < 0, errno == ENOENT {
                    let createStatus = component.withCString { name in
                        Darwin.mkdirat(currentDescriptor, name, mode_t(0o700))
                    }
                    if createStatus != 0, errno != EEXIST {
                        throw currentPOSIXError()
                    }
                    nextDescriptor = component.withCString { name in
                        Darwin.openat(
                            currentDescriptor,
                            name,
                            O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW
                        )
                    }
                }
                guard nextDescriptor >= 0 else { throw currentPOSIXError() }

                _ = Darwin.close(currentDescriptor)
                currentDescriptor = nextDescriptor
                try validateDirectoryDescriptor(
                    currentDescriptor,
                    expectedUserID: expectedUserID,
                    isLockDirectory: index == components.count - 1
                )
            }
            return currentDescriptor
        } catch {
            _ = Darwin.close(currentDescriptor)
            throw error
        }
    }

    private static func validateDirectoryDescriptor(
        _ descriptor: Int32,
        expectedUserID: uid_t,
        isLockDirectory: Bool
    ) throws {
        var metadata = stat()
        guard Darwin.fstat(descriptor, &metadata) == 0 else {
            throw currentPOSIXError()
        }
        try SingleInstanceLockMetadataValidator.validateDirectory(
            metadata,
            expectedUserID: expectedUserID,
            isLockDirectory: isLockDirectory
        )
    }

    private static func validateExistingLockFile(
        named fileName: String,
        in directoryDescriptor: Int32,
        expectedUserID: uid_t
    ) throws {
        var metadata = stat()
        let status = fileName.withCString { name in
            Darwin.fstatat(
                directoryDescriptor,
                name,
                &metadata,
                AT_SYMLINK_NOFOLLOW
            )
        }
        if status == 0 {
            try SingleInstanceLockMetadataValidator.validateFile(
                metadata,
                expectedUserID: expectedUserID
            )
            return
        }

        let fileError = errno
        guard fileError == ENOENT else {
            throw POSIXError(POSIXErrorCode(rawValue: fileError) ?? .EIO)
        }
    }

    private static func currentPOSIXError() -> POSIXError {
        let code = errno
        return POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
    }

    func release() {
        guard descriptor >= 0 else { return }
        _ = Darwin.close(descriptor)
        descriptor = -1
    }
}
