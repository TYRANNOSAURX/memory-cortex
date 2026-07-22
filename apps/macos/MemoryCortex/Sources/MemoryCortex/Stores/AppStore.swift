import Foundation
import Observation
import OSLog

private let liveObservationLogger = Logger(
    subsystem: Bundle.main.bundleIdentifier ?? "org.memory-cortex.app",
    category: "LiveObservation"
)

private let bridgeStateLogger = Logger(
    subsystem: Bundle.main.bundleIdentifier ?? "org.memory-cortex.app",
    category: "BridgeState"
)

struct AppNotice: Identifiable, Equatable, Sendable {
    enum Level: Sendable { case success, information, error }

    let id = UUID()
    let level: Level
    let message: String
}

enum CleanupScanState: Equatable, Sendable {
    case idle
    case scanning
    case ready
    case failed
}

enum CleanupSuggestionDeferral: Equatable, Sendable {
    case differentMemories
    case thirtyDays
}

private struct CleanupSuppressionRecord: Codable, Equatable {
    let spaceHandle: String
    let affectedFactIds: [String]
    let expiresAt: Date?
}

@MainActor
@Observable
final class AppStore {
    private struct NotificationBaseline: Equatable {
        let exactPendingReview: Int?
        let healthStatus: String
    }

    private let bridge: any CortexBridgeClient
    private let authenticator: any PrivacyAuthenticating
    private let notificationDelivery: any CortexNotificationDelivering
    private let notificationMonitorSleeper: any CortexNotificationMonitorSleeping
    private let liveObservationSleeper: any CortexLiveObservationSleeping
    private let defaults: UserDefaults
    private var eventTask: Task<Void, Never>?
    private var notificationMonitorTask: Task<Void, Never>?
    private var liveObservationTask: Task<Void, Never>?
    private var liveObservationPollInFlight = false
    private var mainWindowObservationActive = false
    private var lastSuccessfulObservationAt: Date?
    private var hasStarted = false
    private var connectionRequestGeneration = 0
    private var spaceGeneration = 0
    private var spaceSwitchRequestGeneration = 0
    private var notificationBaseline: NotificationBaseline?

    private(set) var activeSpaceHandle: String?
    private(set) var configuredInstallationID: String
    var connectionState: ConnectionState = .offline
    var connectionMessage = "Memory Cortex is not connected."
    var hello: BridgeHelloResult?
    var activeSession: BridgeOpenSpaceResult?
    var destination: AppDestination = .home
    var summary: BridgeSystemSummaryResult?
    var activity: BridgeActivityResult?
    var memoryPage: BridgeMemoryListResult?
    var searchResult: BridgeSearchResult?
    var selectedMemoryID: String?
    var selectedMemory: BridgeMemoryDetailResult?
    var pendingReview: BridgePendingResult?
    var hygieneScan: BridgeHygieneScanResult?
    var selectedProposalID: String?
    var hygienePreview: BridgeHygienePreviewResult?
    var hygieneDecisionPreview: BridgeHygienePreviewResult?
    private(set) var cleanupScanState: CleanupScanState = .idle
    private(set) var cleanupPreviewIsLoading = false
    private(set) var cleanupDecisionIsLoading = false
    private(set) var cleanupPreviewFailed = false
    private(set) var cleanupDecisionFailed = false
    private(set) var hiddenCleanupSuggestionCount = 0
    var isLoading = false
    var notice: AppNotice?
    var searchText = ""
    var memoryAuthorityFilter: MemoryAuthorityFilter = .all
    var privacyLockEnabled: Bool
    var isPrivacyLocked: Bool
    private(set) var notificationsEnabled: Bool
    private(set) var liveObservationState: LiveObservationState = .inactive

    init(
        bridge: any CortexBridgeClient,
        authenticator: any PrivacyAuthenticating = SystemPrivacyAuthenticator(),
        notificationDelivery: any CortexNotificationDelivering = SystemCortexNotificationDelivery(),
        notificationMonitorSleeper: any CortexNotificationMonitorSleeping = SystemCortexNotificationMonitorSleeper(),
        liveObservationSleeper: any CortexLiveObservationSleeping = SystemCortexLiveObservationSleeper(),
        defaults: UserDefaults = .standard
    ) {
        self.bridge = bridge
        self.authenticator = authenticator
        self.notificationDelivery = notificationDelivery
        self.notificationMonitorSleeper = notificationMonitorSleeper
        self.liveObservationSleeper = liveObservationSleeper
        self.defaults = defaults
        let lock = defaults.bool(forKey: "privacyLockEnabled")
        let savedInstallationID = defaults.string(forKey: "installID") ?? "default"
        configuredInstallationID = LocalInstallation.isValidID(savedInstallationID) ? savedInstallationID : "default"
        privacyLockEnabled = lock
        isPrivacyLocked = lock
        notificationsEnabled = defaults.bool(forKey: "notificationsEnabled")
    }

    var configuredSpaces: [BridgeHelloResult.Space] { hello?.spaces ?? [] }
    var activeSpaceName: String { activeSession?.space.displayName ?? "No space" }
    var isConnected: Bool { connectionState == .connected && activeSession != nil }
    var selectedProposal: BridgeHygieneProposal? {
        hygieneScan?.proposals.first(where: { $0.proposalId == selectedProposalID })
    }
    var recentActivityDigest: RecentActivityDigest {
        guard let activity else {
            return RecentActivityDigest(changesToday: 0, changesTodayIsMinimum: false, latestChangeAt: nil)
        }
        let calendar = Calendar.autoupdatingCurrent
        let changesToday = activity.events.filter { calendar.isDateInToday($0.occurredAt) }
        let oldestReturnedAt = activity.events.map(\.occurredAt).min()
        let minimum = activity.earlierEventsMayExist && oldestReturnedAt.map(calendar.isDateInToday) == true
        return RecentActivityDigest(
            changesToday: changesToday.count,
            changesTodayIsMinimum: minimum,
            latestChangeAt: activity.events.map(\.occurredAt).max()
        )
    }

    func start() async {
        guard !hasStarted else { return }
        let connectionRequest = connectionRequestGeneration
        hasStarted = true
        connectionState = .connecting
        connectionMessage = "Opening the local bridge…"
        do {
            let hello = try await bridge.connect()
            guard connectionRequest == connectionRequestGeneration else { return }
            self.hello = hello
            guard let first = hello.spaces.first else { throw CortexBridgeError.missingCapability }
            let session = try await bridge.openSpace(spaceHandle: first.spaceHandle)
            guard connectionRequest == connectionRequestGeneration else {
                await bridge.closeSpace(sessionToken: session.spaceSession)
                return
            }
            spaceGeneration += 1
            activeSession = session
            activeSpaceHandle = first.spaceHandle
            notificationBaseline = nil
            lastSuccessfulObservationAt = nil
            connectionState = .connected
            connectionMessage = "Connected to \(session.space.displayName)"
            listenForEvents()
            updateNotificationMonitor()
            await refreshCurrentDestination()
            updateLiveObservationMonitor()
        } catch let error as CortexBridgeError {
            guard connectionRequest == connectionRequestGeneration else { return }
            connectionState = error == .incompatibleProtocol ? .incompatible : .offline
            connectionMessage = safeMessage(error)
            bridgeStateLogger.error("Bridge connection failed: \(error.diagnosticCode, privacy: .public)")
        } catch {
            guard connectionRequest == connectionRequestGeneration else { return }
            connectionState = .offline
            connectionMessage = "The local Memory Cortex engine could not start. [MC-APP-001]"
            bridgeStateLogger.error("Bridge connection failed: MC-APP-001")
        }
    }

    func reconnect() async {
        connectionRequestGeneration += 1
        let connectionRequest = connectionRequestGeneration
        spaceSwitchRequestGeneration += 1
        stopNotificationMonitor()
        stopLiveObservationMonitor()
        eventTask?.cancel()
        eventTask = nil
        connectionState = .connecting
        connectionMessage = "Reconnecting to the selected installation…"
        hello = nil
        activeSession = nil
        activeSpaceHandle = nil
        spaceGeneration += 1
        notificationBaseline = nil
        lastSuccessfulObservationAt = nil
        clearSpaceScopedState()
        await bridge.stop()
        guard connectionRequest == connectionRequestGeneration else { return }
        hasStarted = false
        await start()
    }

    func switchInstallation(to installID: String) async {
        guard LocalInstallation.isValidID(installID), installID != configuredInstallationID else { return }
        defaults.set(installID, forKey: "installID")
        configuredInstallationID = installID
        await reconnect()
    }

    func switchSpace(to spaceHandle: String) async {
        guard activeSpaceHandle != spaceHandle, hello?.spaces.contains(where: { $0.spaceHandle == spaceHandle }) == true else { return }
        spaceSwitchRequestGeneration += 1
        let switchRequest = spaceSwitchRequestGeneration
        isLoading = true
        defer { isLoading = false }
        do {
            // Open first, then atomically swap. A failed open leaves the old
            // valid session intact instead of publishing a closed token.
            let replacement = try await bridge.openSpace(spaceHandle: spaceHandle)
            guard switchRequest == spaceSwitchRequestGeneration else {
                await bridge.closeSpace(sessionToken: replacement.spaceSession)
                return
            }
            let previous = activeSession
            stopNotificationMonitor()
            stopLiveObservationMonitor()
            spaceGeneration += 1
            activeSession = replacement
            activeSpaceHandle = spaceHandle
            notificationBaseline = nil
            lastSuccessfulObservationAt = nil
            connectionMessage = "Connected to \(replacement.space.displayName)"
            clearSpaceScopedState()
            if let previous { await bridge.closeSpace(sessionToken: previous.spaceSession) }
            updateNotificationMonitor()
            await refreshCurrentDestination()
            updateLiveObservationMonitor()
        } catch {
            present(error)
        }
    }

    func selectDestination(_ destination: AppDestination) async {
        self.destination = destination
        await refreshCurrentDestination()
    }

    func refreshCurrentDestination() async {
        guard !isPrivacyLocked else {
            clearSensitiveContent()
            return
        }
        guard let token = activeSession?.spaceSession else { return }
        let generation = spaceGeneration
        isLoading = true
        defer { isLoading = false }
        do {
            switch destination {
            case .home:
                let newSummary = try await request(BridgeSystemSummaryResult.self, method: BridgeMethod.systemSummary, token: token, params: [:])
                guard acceptsResult(token: token, generation: generation) else { return }
                await acceptSummary(newSummary, token: token, generation: generation)
                guard acceptsResult(token: token, generation: generation) else { return }
                let newActivity = try await request(
                    BridgeActivityResult.self,
                    method: BridgeMethod.recentActivity,
                    token: token,
                    params: ["limit": .integer(30)]
                )
                guard acceptsResult(token: token, generation: generation) else { return }
                activity = newActivity
            case .memories:
                try await loadMemories(reset: true)
            case .review:
                let result = try await request(
                    BridgePendingResult.self,
                    method: BridgeMethod.pendingReview,
                    token: token,
                    params: ["limit": .integer(100)]
                )
                guard acceptsResult(token: token, generation: generation) else { return }
                pendingReview = result
            case .cleanup:
                // Never leave a previously acknowledged preview visible while
                // its backing proposal set is being refreshed.
                cleanupScanState = .scanning
                cleanupPreviewIsLoading = false
                cleanupDecisionIsLoading = false
                cleanupPreviewFailed = false
                cleanupDecisionFailed = false
                hiddenCleanupSuggestionCount = 0
                hygieneScan = nil
                selectedProposalID = nil
                hygienePreview = nil
                hygieneDecisionPreview = nil
                let result = try await request(
                    BridgeHygieneScanResult.self,
                    method: BridgeMethod.hygienePropose,
                    token: token,
                    params: ["action": .string("scan"), "limit": .integer(50)]
                )
                guard acceptsResult(token: token, generation: generation) else { return }
                let visibleResult = applyCleanupSuppressions(to: result)
                hygieneScan = visibleResult
                cleanupScanState = .ready
                selectedProposalID = visibleResult.proposals.first?.proposalId
                if let proposal = selectedProposal { await previewHygiene(proposal) }
            case .sources, .system, .privacy:
                let newSummary = try await request(BridgeSystemSummaryResult.self, method: BridgeMethod.systemSummary, token: token, params: [:])
                guard acceptsResult(token: token, generation: generation) else { return }
                await acceptSummary(newSummary, token: token, generation: generation)
            }
        } catch {
            if acceptsResult(token: token, generation: generation) {
                if destination == .cleanup {
                    cleanupScanState = .failed
                    hygieneScan = nil
                    selectedProposalID = nil
                    hygienePreview = nil
                    hygieneDecisionPreview = nil
                }
                present(error)
            }
        }
    }

    /// Refreshes only the truth shown by the menu-bar companion. It is
    /// intentionally independent of the main-window destination.
    func refreshMenuBarSnapshot() async {
        guard !isPrivacyLocked, let token = activeSession?.spaceSession else { return }
        let generation = spaceGeneration
        isLoading = true
        defer { isLoading = false }
        do {
            let newSummary = try await request(
                BridgeSystemSummaryResult.self,
                method: BridgeMethod.systemSummary,
                token: token,
                params: [:]
            )
            guard acceptsResult(token: token, generation: generation) else { return }
            await acceptSummary(newSummary, token: token, generation: generation)
            guard acceptsResult(token: token, generation: generation) else { return }

            let newActivity = try await request(
                BridgeActivityResult.self,
                method: BridgeMethod.recentActivity,
                token: token,
                params: ["limit": .integer(30)]
            )
            guard acceptsResult(token: token, generation: generation) else { return }
            activity = newActivity
        } catch {
            if acceptsResult(token: token, generation: generation) { present(error) }
        }
    }

    func loadMemories(reset: Bool) async throws {
        guard !isPrivacyLocked, let token = activeSession?.spaceSession else { throw CortexBridgeError.notConnected }
        let generation = spaceGeneration
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !query.isEmpty {
            var params: [String: JSONValue] = [
                "query": .string(query.prefixUTF16Units(500)),
                "limit": .integer(100),
                "includeProvenance": .bool(true),
            ]
            if let authority = memoryAuthorityFilter.wireValue {
                params["filters"] = .object(["authorities": .array([.string(authority)])])
            }
            let result = try await request(
                BridgeSearchResult.self,
                method: BridgeMethod.searchMemories,
                token: token,
                params: params
            )
            guard acceptsResult(token: token, generation: generation) else { throw CancellationError() }
            searchResult = result
            memoryPage = nil
            selectedMemoryID = searchResult?.items.first?.documentId
        } else {
            let cursor = reset ? nil : memoryPage?.nextCursor
            var params: [String: JSONValue] = ["limit": .integer(100)]
            if let cursor { params["cursor"] = .string(cursor) }
            if let authority = memoryAuthorityFilter.wireValue {
                params["filters"] = .object(["authorities": .array([.string(authority)])])
            }
            let page = try await request(
                BridgeMemoryListResult.self,
                method: BridgeMethod.listMemories,
                token: token,
                params: params
            )
            guard acceptsResult(token: token, generation: generation) else { throw CancellationError() }
            if reset || memoryPage == nil {
                memoryPage = page
            } else if let existing = memoryPage {
                memoryPage = BridgeMemoryListResult(
                    memories: existing.memories + page.memories,
                    facets: page.facets,
                    nextCursor: page.nextCursor,
                    partial: existing.partial || page.partial,
                    headRevision: page.headRevision
                )
            }
            searchResult = nil
            selectedMemoryID = selectedMemoryID ?? memoryPage?.memories.first?.factId
        }
        if let selectedMemoryID { try await loadMemoryDetail(selectedMemoryID) }
    }

    func searchMemories() async {
        isLoading = true
        defer { isLoading = false }
        do { try await loadMemories(reset: true) } catch { present(error) }
    }

    func setMemoryAuthorityFilter(_ filter: MemoryAuthorityFilter) async {
        guard filter != memoryAuthorityFilter else { return }
        memoryAuthorityFilter = filter
        selectedMemoryID = nil
        selectedMemory = nil
        memoryPage = nil
        searchResult = nil
        await searchMemories()
    }

    func loadMoreMemories() async {
        guard memoryPage?.nextCursor != nil else { return }
        isLoading = true
        defer { isLoading = false }
        do { try await loadMemories(reset: false) } catch { present(error) }
    }

    func loadMemoryDetail(_ factID: String) async throws {
        guard let token = activeSession?.spaceSession, !isPrivacyLocked else { throw CortexBridgeError.notConnected }
        let generation = spaceGeneration
        try await loadMemoryDetail(factID, token: token, generation: generation)
    }

    private func loadMemoryDetail(_ factID: String, token: String, generation: Int) async throws {
        guard acceptsResult(token: token, generation: generation) else { throw CancellationError() }
        selectedMemoryID = factID
        let detail = try await request(
            BridgeMemoryDetailResult.self,
            method: BridgeMethod.memoryDetail,
            token: token,
            params: ["factId": .string(factID)]
        )
        guard acceptsResult(token: token, generation: generation) else { throw CancellationError() }
        selectedMemory = detail
    }

    func selectMemory(_ factID: String) async {
        do { try await loadMemoryDetail(factID) } catch { present(error) }
    }

    func correctMemory(_ draft: CorrectionDraft, context: MemoryMutationContext) async -> Bool {
        guard let token = activeSession?.spaceSession,
              context.reviewedValueType == .string
        else {
            notice = AppNotice(level: .information, message: "Protocol 1 edits string memories only in this screen.")
            return false
        }
        let generation = spaceGeneration
        let value = draft.value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.utf16.count <= 8_000 else {
            notice = AppNotice(level: .error, message: "Enter a value between 1 and 8,000 characters.")
            return false
        }
        let params: [String: JSONValue] = [
            "factId": .string(context.factId),
            "expectedRevision": .string(context.headRevision),
            "value": .object(["type": .string("string"), "value": .string(value)]),
        ]
        do {
            let result = try await request(
                BridgeMutationResult.self,
                method: BridgeMethod.correctMemory,
                token: token,
                params: params
            )
            guard acceptsResult(token: token, generation: generation) else { return false }
            guard let currentFactID = result.currentFactId else { throw CortexBridgeError.malformedMessage }
            try await loadMemoryDetail(currentFactID, token: token, generation: generation)
            guard acceptsResult(token: token, generation: generation) else { return false }
            notice = AppNotice(level: .success, message: "Correction saved as a new append-only fact version.")
            return true
        } catch {
            await reloadAfterConflict(error, factID: context.factId, token: token, generation: generation)
            return false
        }
    }

    func retractMemory(reason: String, context: MemoryMutationContext) async -> Bool {
        guard let token = activeSession?.spaceSession else { return false }
        let reason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let generation = spaceGeneration
        guard !reason.isEmpty, reason.utf16.count <= 512 else {
            notice = AppNotice(level: .error, message: "A retraction reason is required (512 characters maximum).")
            return false
        }
        let params: [String: JSONValue] = [
            "factId": .string(context.factId),
            "expectedRevision": .string(context.headRevision),
            "reason": .string(reason),
        ]
        do {
            _ = try await request(
                BridgeMutationResult.self,
                method: BridgeMethod.retractMemory,
                token: token,
                params: params
            )
            guard acceptsResult(token: token, generation: generation) else { return false }
            selectedMemory = nil
            selectedMemoryID = nil
            try await loadMemories(reset: true)
            guard acceptsResult(token: token, generation: generation) else { return false }
            notice = AppNotice(level: .success, message: "Memory retracted. Its audit history remains intact.")
            return true
        } catch {
            await reloadAfterConflict(error, factID: context.factId, token: token, generation: generation)
            return false
        }
    }

    func promote(_ context: PromotionContext) async -> Bool {
        guard let token = activeSession?.spaceSession else { return false }
        let generation = spaceGeneration
        let params: [String: JSONValue] = [
            "factId": .string(context.candidate.factId),
            "expectedRevision": .string(context.headRevision),
        ]
        do {
            _ = try await request(
                BridgeMutationResult.self,
                method: BridgeMethod.promoteMemory,
                token: token,
                params: params
            )
            guard acceptsResult(token: token, generation: generation) else { return false }
            let result = try await request(
                BridgePendingResult.self,
                method: BridgeMethod.pendingReview,
                token: token,
                params: ["limit": .integer(100)]
            )
            guard acceptsResult(token: token, generation: generation) else { return false }
            pendingReview = result
            notice = AppNotice(level: .success, message: "Candidate promoted with its provenance intact.")
            return true
        } catch {
            guard acceptsResult(token: token, generation: generation) else { return false }
            present(error)
            await refreshCurrentDestination()
            return false
        }
    }

    func loadMorePendingReview() async {
        guard let token = activeSession?.spaceSession,
              let existing = pendingReview,
              let cursor = existing.nextCursor else { return }
        let generation = spaceGeneration
        isLoading = true
        defer { isLoading = false }
        do {
            let page = try await request(
                BridgePendingResult.self,
                method: BridgeMethod.pendingReview,
                token: token,
                params: ["cursor": .string(cursor), "limit": .integer(100)]
            )
            guard acceptsResult(token: token, generation: generation) else { return }
            // A changed head invalidates promotion preconditions for the old
            // page. Refresh instead of combining two authority snapshots.
            if page.headRevision != existing.headRevision {
                let replacement = try await request(
                    BridgePendingResult.self,
                    method: BridgeMethod.pendingReview,
                    token: token,
                    params: ["limit": .integer(100)]
                )
                guard acceptsResult(token: token, generation: generation) else { return }
                pendingReview = replacement
            } else {
                pendingReview = BridgePendingResult(
                    candidates: existing.candidates + page.candidates,
                    nextCursor: page.nextCursor,
                    headRevision: page.headRevision
                )
            }
        } catch {
            if acceptsResult(token: token, generation: generation) { present(error) }
        }
    }

    /// Selection is deliberately synchronous so an old preview disappears in
    /// the same UI transaction as the selected row changes.
    func selectProposal(_ proposal: BridgeHygieneProposal) {
        selectedProposalID = proposal.proposalId
        hygienePreview = nil
        hygieneDecisionPreview = nil
        cleanupPreviewIsLoading = false
        cleanupDecisionIsLoading = false
        cleanupPreviewFailed = false
        cleanupDecisionFailed = false
    }

    func dismissHygieneProposalFromScan(_ proposalID: String) async {
        guard hygieneScan?.proposals.contains(where: { $0.proposalId == proposalID }) == true else { return }
        await removeCleanupProposalFromVisibleScan(proposalID)
        notice = AppNotice(
            level: .information,
            message: "Suggestion dismissed from this scan only. No memory changed, and it may reappear in a future scan."
        )
    }

    private func removeCleanupProposalFromVisibleScan(_ proposalID: String) async {
        guard let scan = hygieneScan,
              let removedIndex = scan.proposals.firstIndex(where: { $0.proposalId == proposalID })
        else { return }
        let remaining = scan.proposals.filter { $0.proposalId != proposalID }
        hygieneScan = BridgeHygieneScanResult(scan: scan.scan, proposals: remaining)
        hygienePreview = nil
        hygieneDecisionPreview = nil
        cleanupPreviewIsLoading = false
        cleanupDecisionIsLoading = false
        cleanupPreviewFailed = false
        cleanupDecisionFailed = false
        let next = remaining.isEmpty ? nil : remaining[min(removedIndex, remaining.count - 1)]
        selectedProposalID = next?.proposalId
        if let next { await previewHygiene(next) }
    }

    func previewHygiene(_ proposal: BridgeHygieneProposal) async {
        guard !isPrivacyLocked, selectedProposalID == proposal.proposalId,
              let token = activeSession?.spaceSession else { return }
        let generation = spaceGeneration
        cleanupPreviewIsLoading = true
        cleanupPreviewFailed = false
        hygieneDecisionPreview = nil
        cleanupDecisionFailed = false
        defer {
            if acceptsResult(token: token, generation: generation),
               selectedProposalID == proposal.proposalId {
                cleanupPreviewIsLoading = false
            }
        }
        do {
            let preview = try await request(
                BridgeHygienePreviewResult.self,
                method: BridgeMethod.hygienePreview,
                token: token,
                params: ["proposalId": .string(proposal.proposalId)]
            )
            guard preview.proposalId == proposal.proposalId else {
                throw CortexBridgeError.malformedMessage
            }
            guard acceptsResult(token: token, generation: generation),
                  selectedProposalID == proposal.proposalId else { return }
            hygienePreview = preview
        } catch {
            if acceptsResult(token: token, generation: generation),
               selectedProposalID == proposal.proposalId {
                hygienePreview = nil
                cleanupPreviewFailed = true
                present(error)
            }
        }
    }

    func prepareDuplicateRetraction(keepFactID: String, stopUsingFactID: String) async -> Bool {
        guard !isPrivacyLocked,
              let token = activeSession?.spaceSession,
              let candidate = hygienePreview,
              candidate.action == "merge",
              !candidate.stale,
              isScopedDuplicateCandidate(candidate),
              keepFactID != stopUsingFactID,
              candidate.affectedFactIds.contains(keepFactID),
              candidate.affectedFactIds.contains(stopUsingFactID),
              let retained = candidate.before.first(where: { $0.factId == keepFactID }),
              let retracted = candidate.before.first(where: { $0.factId == stopUsingFactID }),
              let selectedProposalID,
              candidate.proposalId == selectedProposalID
        else {
            notice = AppNotice(level: .information, message: "The duplicate comparison changed. Review it again before choosing.")
            return false
        }
        let duplicateProof = BridgeDuplicateProof(
            retained: BridgeHygieneFactBinding(
                factId: retained.factId,
                revision: retained.revision,
                valueHash: retained.valueHash
            ),
            retracted: BridgeHygieneFactBinding(
                factId: retracted.factId,
                revision: retracted.revision,
                valueHash: retracted.valueHash
            )
        )
        let generation = spaceGeneration
        cleanupDecisionIsLoading = true
        cleanupDecisionFailed = false
        hygieneDecisionPreview = nil
        defer {
            if acceptsResult(token: token, generation: generation),
               self.selectedProposalID == selectedProposalID {
                cleanupDecisionIsLoading = false
            }
        }
        do {
            let proposal = try await request(
                BridgeHygieneProposal.self,
                method: BridgeMethod.hygienePropose,
                token: token,
                params: [
                    "action": .string("retract"),
                    "factId": .string(stopUsingFactID),
                    "reason": .string("Exact duplicate; the user chose the matching memory to remain current in Clean Up."),
                    "duplicateProof": duplicateProofJSON(duplicateProof),
                ]
            )
            guard proposal.action == "retract",
                  proposal.commitSupported,
                  proposal.affectedFactIds == [stopUsingFactID, keepFactID],
                  proposal.duplicateProof == duplicateProof
            else { throw CortexBridgeError.malformedMessage }
            let preview = try await request(
                BridgeHygienePreviewResult.self,
                method: BridgeMethod.hygienePreview,
                token: token,
                params: ["proposalId": .string(proposal.proposalId)]
            )
            guard preview.proposalId == proposal.proposalId,
                  preview.action == "retract",
                  preview.commitSupported,
                  preview.affectedFactIds == [stopUsingFactID, keepFactID],
                  preview.duplicateProof == duplicateProof,
                  preview.before.map(\.factId) == [stopUsingFactID, keepFactID]
            else { throw CortexBridgeError.malformedMessage }
            guard acceptsResult(token: token, generation: generation),
                  self.selectedProposalID == selectedProposalID else { return false }
            hygieneDecisionPreview = preview
            return true
        } catch {
            if acceptsResult(token: token, generation: generation),
               self.selectedProposalID == selectedProposalID {
                hygieneDecisionPreview = nil
                cleanupDecisionFailed = true
                present(error)
            }
            return false
        }
    }

    func deferCleanupSuggestion(_ proposal: BridgeHygieneProposal, as choice: CleanupSuggestionDeferral) async {
        guard proposal.action == "merge", proposal.affectedFactIds.count == 2,
              let spaceHandle = activeSpaceHandle else { return }
        let expiration: Date? = switch choice {
        case .differentMemories: nil
        case .thirtyDays:
            Calendar.autoupdatingCurrent.date(byAdding: .day, value: 30, to: Date())
                ?? Date().addingTimeInterval(30 * 24 * 60 * 60)
        }
        var records = cleanupSuppressionRecords()
        let affectedFactIds = proposal.affectedFactIds.sorted()
        records.removeAll {
            $0.spaceHandle == spaceHandle && $0.affectedFactIds == affectedFactIds
        }
        records.append(CleanupSuppressionRecord(
            spaceHandle: spaceHandle,
            affectedFactIds: affectedFactIds,
            expiresAt: expiration
        ))
        saveCleanupSuppressionRecords(records)
        hiddenCleanupSuggestionCount += 1
        await removeCleanupProposalFromVisibleScan(proposal.proposalId)
        notice = AppNotice(
            level: .information,
            message: choice == .differentMemories
                ? "Marked as different memories for this installation. No memory changed."
                : "Suggestion snoozed for 30 days. No memory changed."
        )
    }

    func restoreHiddenCleanupSuggestions() async {
        guard let spaceHandle = activeSpaceHandle else { return }
        var records = cleanupSuppressionRecords()
        records.removeAll { $0.spaceHandle == spaceHandle }
        saveCleanupSuppressionRecords(records)
        hiddenCleanupSuggestionCount = 0
        await refreshCurrentDestination()
    }

    private func applyCleanupSuppressions(to result: BridgeHygieneScanResult) -> BridgeHygieneScanResult {
        guard let spaceHandle = activeSpaceHandle else {
            hiddenCleanupSuggestionCount = 0
            return result
        }
        let now = Date()
        let stored = cleanupSuppressionRecords()
        let active = stored.filter { record in
            record.expiresAt.map { $0 > now } ?? true
        }
        if active != stored { saveCleanupSuppressionRecords(active) }
        let suppressedPairs = active
            .filter { $0.spaceHandle == spaceHandle }
            .map(\.affectedFactIds)
        let visible = result.proposals.filter { proposal in
            guard proposal.action == "merge", proposal.affectedFactIds.count == 2 else { return true }
            return !suppressedPairs.contains(proposal.affectedFactIds.sorted())
        }
        hiddenCleanupSuggestionCount = result.proposals.count - visible.count
        return BridgeHygieneScanResult(scan: result.scan, proposals: visible)
    }

    private func isScopedDuplicateCandidate(_ preview: BridgeHygienePreviewResult) -> Bool {
        guard preview.before.count == 2 else { return false }
        let first = preview.before[0]
        let second = preview.before[1]
        return first.factId != second.factId
            && Set(preview.affectedFactIds) == Set([first.factId, second.factId])
            && first.entityId == second.entityId
            && first.attribute == second.attribute
            && first.path != second.path
            && first.valueType == second.valueType
            && first.valueHash == second.valueHash
    }

    private func duplicateProofJSON(_ proof: BridgeDuplicateProof) -> JSONValue {
        func binding(_ value: BridgeHygieneFactBinding) -> JSONValue {
            .object([
                "factId": .string(value.factId),
                "revision": .integer(value.revision),
                "valueHash": .string(value.valueHash),
            ])
        }
        return .object([
            "retained": binding(proof.retained),
            "retracted": binding(proof.retracted),
        ])
    }

    private var cleanupSuppressionDefaultsKey: String {
        "cleanupSuppressions.v1.\(configuredInstallationID)"
    }

    private func cleanupSuppressionRecords() -> [CleanupSuppressionRecord] {
        guard let data = defaults.data(forKey: cleanupSuppressionDefaultsKey) else { return [] }
        guard let records = try? JSONDecoder().decode([CleanupSuppressionRecord].self, from: data) else {
            defaults.removeObject(forKey: cleanupSuppressionDefaultsKey)
            return []
        }
        return records
    }

    private func saveCleanupSuppressionRecords(_ records: [CleanupSuppressionRecord]) {
        let bounded = Array(records.suffix(500))
        guard !bounded.isEmpty else {
            defaults.removeObject(forKey: cleanupSuppressionDefaultsKey)
            return
        }
        if let data = try? JSONEncoder().encode(bounded) {
            defaults.set(data, forKey: cleanupSuppressionDefaultsKey)
        }
    }

    func commitSupportedHygienePreview(context: HygieneCommitContext) async -> Bool {
        let preview = [hygieneDecisionPreview, hygienePreview]
            .compactMap { $0 }
            .first(where: context.matches)
        guard let token = activeSession?.spaceSession, let preview,
              context.matches(preview), preview.commitSupported,
              preview.action != "merge", !preview.stale
        else {
            notice = AppNotice(level: .information, message: "The cleanup preview changed. Review the current preview before committing.")
            return false
        }
        let generation = spaceGeneration
        do {
            _ = try await request(
                BridgeMutationResult.self,
                method: BridgeMethod.hygieneCommit,
                token: token,
                params: [
                    "proposalId": .string(context.proposalId),
                    "confirmationToken": .string(context.confirmationToken),
                ]
            )
            guard acceptsResult(token: token, generation: generation) else { return false }
            hygienePreview = nil
            hygieneDecisionPreview = nil
            await refreshCurrentDestination()
            guard acceptsResult(token: token, generation: generation) else { return false }
            notice = AppNotice(level: .success, message: "Stopped using the duplicate. Its source and audit history remain intact.")
            return true
        } catch {
            guard acceptsResult(token: token, generation: generation) else { return false }
            present(error)
            await refreshCurrentDestination()
            return false
        }
    }

    func enablePrivacyLock() {
        privacyLockEnabled = true
        defaults.set(true, forKey: "privacyLockEnabled")
        lockPrivacy()
    }

    func disablePrivacyLock() async {
        do {
            try await authenticator.authenticate(reason: "Turn off the Memory Cortex privacy lock")
            privacyLockEnabled = false
            isPrivacyLocked = false
            defaults.set(false, forKey: "privacyLockEnabled")
            await refreshCurrentDestination()
            updateNotificationMonitor()
            updateLiveObservationMonitor()
        } catch {
            notice = AppNotice(level: .information, message: "Privacy lock remains enabled.")
        }
    }

    func lockPrivacy() {
        guard privacyLockEnabled else { return }
        isPrivacyLocked = true
        stopNotificationMonitor()
        stopLiveObservationMonitor()
        clearSensitiveContent()
    }

    func unlockPrivacy() async {
        guard privacyLockEnabled else { isPrivacyLocked = false; return }
        do {
            try await authenticator.authenticate(reason: "View Memory Cortex content")
            isPrivacyLocked = false
            await refreshCurrentDestination()
            updateNotificationMonitor()
            updateLiveObservationMonitor()
        } catch {
            notice = AppNotice(level: .information, message: "Memory content remains locked.")
        }
    }

    /// Notifications are opt-in. The system prompt is requested only from
    /// this explicit enable action, never during launch or background refresh.
    func setNotificationsEnabled(_ enabled: Bool) async {
        guard enabled else {
            notificationsEnabled = false
            defaults.set(false, forKey: "notificationsEnabled")
            notificationBaseline = summary.map(Self.notificationBaseline)
            stopNotificationMonitor()
            return
        }

        let granted = await notificationDelivery.requestAuthorization()
        guard granted else {
            notificationsEnabled = false
            defaults.set(false, forKey: "notificationsEnabled")
            stopNotificationMonitor()
            notice = AppNotice(level: .information, message: "Notifications remain off. You can change permission in System Settings.")
            return
        }
        notificationsEnabled = true
        defaults.set(true, forKey: "notificationsEnabled")
        // Enabling establishes a baseline. It never reports the current state
        // as a new event.
        notificationBaseline = summary.map(Self.notificationBaseline)
        updateNotificationMonitor()
    }

    func shutdown() async {
        stopNotificationMonitor()
        stopLiveObservationMonitor()
        eventTask?.cancel()
        eventTask = nil
        await bridge.stop()
    }

    /// Called by the main window as its visibility changes.
    /// The menu-bar companion has its own low-frequency refresh loop, so this
    /// two-second watcher runs only while the main window is presented. It
    /// intentionally continues when another app owns keyboard focus.
    func setMainWindowObservationActive(_ active: Bool) {
        guard mainWindowObservationActive != active else { return }
        mainWindowObservationActive = active
        updateLiveObservationMonitor()
    }

    /// Lightweight, single-flight snapshot used by the visible-window watcher
    /// and deterministic tests. Failures update a content-free state/code and
    /// never create repeated toast messages.
    func pollLiveSnapshot(requireVisibleWindow: Bool = false) async {
        guard !liveObservationPollInFlight, !isLoading,
              !isPrivacyLocked, connectionState == .connected,
              let token = activeSession?.spaceSession
        else { return }

        liveObservationPollInFlight = true
        defer { liveObservationPollInFlight = false }
        let generation = spaceGeneration
        let previousHead = summary?.ledger.head.sequence
        let previousState = liveObservationState

        do {
            // activity.recent is the lightweight ledger observation path.
            // system.summary includes health work (including SQLite checks),
            // so request it only when activity proves the ledger advanced.
            let newActivity = try await request(
                BridgeActivityResult.self,
                method: BridgeMethod.recentActivity,
                token: token,
                params: ["limit": .integer(30)]
            )
            guard !Task.isCancelled,
                  acceptsResult(token: token, generation: generation)
            else { return }
            activity = newActivity

            let observedSequence = newActivity.events.map(\.sequence).max()
            let ledgerAdvanced = previousHead == nil || observedSequence.map { $0 > (previousHead ?? -1) } == true
            if ledgerAdvanced {
                let newSummary = try await request(
                    BridgeSystemSummaryResult.self,
                    method: BridgeMethod.systemSummary,
                    token: token,
                    params: [:]
                )
                guard !Task.isCancelled,
                      acceptsResult(token: token, generation: generation)
                else { return }
                await acceptSummary(newSummary, token: token, generation: generation)
            }

            // Summary acceptance can suspend while notifications are
            // delivered. Window closure, privacy lock, or shutdown may cancel
            // this watcher during that suspension; never resurrect its state.
            guard !Task.isCancelled,
                  (!requireVisibleWindow || mainWindowObservationActive),
                  acceptsResult(token: token, generation: generation)
            else { return }
            let checkedAt = Date()
            lastSuccessfulObservationAt = checkedAt
            liveObservationState = .watching(lastCheckedAt: checkedAt)

            if ledgerAdvanced {
                liveObservationLogger.info(
                    "Observed saved-memory ledger advance to sequence \(observedSequence ?? 0, privacy: .public)"
                )
            } else if case .delayed = previousState {
                liveObservationLogger.info("Saved-memory watcher recovered")
            }
        } catch {
            guard !Task.isCancelled, acceptsResult(token: token, generation: generation)
            else { return }
            let code = diagnosticCode(for: error)
            liveObservationState = .delayed(
                lastSuccessfulAt: lastSuccessfulObservationAt,
                diagnosticCode: code
            )
            if case let .delayed(_, previousCode) = previousState, previousCode == code {
                return
            }
            liveObservationLogger.error("Saved-memory watcher delayed: \(code, privacy: .public)")
        }
    }

    private func updateLiveObservationMonitor() {
        guard mainWindowObservationActive, !isPrivacyLocked, isConnected else {
            stopLiveObservationMonitor()
            return
        }
        guard liveObservationTask == nil else { return }
        let sleeper = liveObservationSleeper
        liveObservationLogger.info("Saved-memory watcher started")
        liveObservationTask = Task { [weak self] in
            await self?.pollLiveSnapshot(requireVisibleWindow: true)
            while !Task.isCancelled {
                do { try await sleeper.sleepUntilNextPoll() } catch { return }
                guard !Task.isCancelled else { return }
                await self?.pollLiveSnapshot(requireVisibleWindow: true)
            }
        }
    }

    private func stopLiveObservationMonitor() {
        guard liveObservationTask != nil || liveObservationState != .inactive else { return }
        liveObservationTask?.cancel()
        liveObservationTask = nil
        liveObservationState = .inactive
        liveObservationLogger.info("Saved-memory watcher stopped")
    }

    private func diagnosticCode(for error: Error) -> String {
        (error as? CortexBridgeError)?.diagnosticCode ?? "MC-APP-002"
    }

    private func listenForEvents() {
        eventTask?.cancel()
        let bridge = bridge
        eventTask = Task { [weak self] in
            let events = await bridge.events()
            for await event in events {
                guard !Task.isCancelled else { return }
                await self?.handle(event)
            }
        }
    }

    private func handle(_ event: BridgeEvent) async {
        guard event.spaceSession == activeSession?.spaceSession else { return }
        guard event.event == "memory.changed", !isPrivacyLocked else { return }
        await refreshMenuBarSnapshot()
        if destination != .home { await refreshCurrentDestination() }
    }

    /// Explicit poll seam used by the low-frequency monitor and deterministic
    /// tests. Errors are intentionally silent; foreground actions retain their
    /// normal fixed user-facing errors.
    func pollNotificationSummary() async {
        guard notificationsEnabled, !isPrivacyLocked,
              connectionState == .connected,
              let token = activeSession?.spaceSession
        else { return }
        let generation = spaceGeneration
        do {
            let newSummary = try await request(
                BridgeSystemSummaryResult.self,
                method: BridgeMethod.systemSummary,
                token: token,
                params: [:]
            )
            guard acceptsResult(token: token, generation: generation) else { return }
            await acceptSummary(newSummary, token: token, generation: generation)
        } catch {
            // Background observation never exposes engine errors or paths.
        }
    }

    private func updateNotificationMonitor() {
        stopNotificationMonitor()
        guard notificationsEnabled, !isPrivacyLocked, isConnected else { return }
        let sleeper = notificationMonitorSleeper
        notificationMonitorTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await sleeper.sleepUntilNextPoll() } catch { return }
                guard !Task.isCancelled else { return }
                await self?.pollNotificationSummary()
            }
        }
    }

    private func stopNotificationMonitor() {
        notificationMonitorTask?.cancel()
        notificationMonitorTask = nil
    }

    private func clearSpaceScopedState() {
        summary = nil
        clearSensitiveContent()
    }

    private func clearSensitiveContent() {
        searchText = ""
        summary = nil
        activity = nil
        memoryPage = nil
        searchResult = nil
        selectedMemoryID = nil
        selectedMemory = nil
        pendingReview = nil
        hygieneScan = nil
        selectedProposalID = nil
        hygienePreview = nil
        hygieneDecisionPreview = nil
        cleanupScanState = .idle
        cleanupPreviewIsLoading = false
        cleanupDecisionIsLoading = false
        cleanupPreviewFailed = false
        cleanupDecisionFailed = false
        hiddenCleanupSuggestionCount = 0
        notificationBaseline = nil
    }

    private func request<T: Decodable>(
        _ type: T.Type,
        method: String,
        token: String,
        params: [String: JSONValue]
    ) async throws -> T {
        let value = try await bridge.scopedRequest(
            method: method,
            sessionToken: token,
            params: .object(params)
        )
        try BridgeResultValidator.validate(method: method, value: value)
        return try BridgeCoding.decoder().decode(type, from: BridgeCoding.encoder().encode(value))
    }

    private func acceptsResult(token: String, generation: Int) -> Bool {
        !isPrivacyLocked && generation == spaceGeneration && token == activeSession?.spaceSession
    }

    private func acceptSummary(_ newSummary: BridgeSystemSummaryResult, token: String, generation: Int) async {
        guard acceptsResult(token: token, generation: generation) else { return }
        summary = newSummary
        let previous = notificationBaseline
        let current = Self.notificationBaseline(newSummary)
        notificationBaseline = current
        guard notificationsEnabled, let previous else { return }

        var notifications: [CortexNotification] = []
        if let before = previous.exactPendingReview,
           let after = current.exactPendingReview,
           after > before
        {
            notifications.append(CortexNotification(
                kind: .reviewQueueIncreased,
                title: "Memory review queue changed",
                body: "New memories are waiting for review."
            ))
        }
        if previous.healthStatus == "healthy",
           current.healthStatus == "degraded" || current.healthStatus == "unavailable"
        {
            notifications.append(CortexNotification(
                kind: .healthDegraded,
                title: "Memory Cortex health changed",
                body: "The local memory system needs attention."
            ))
        }
        for notification in notifications {
            guard acceptsResult(token: token, generation: generation) else { return }
            try? await notificationDelivery.deliver(notification)
        }
    }

    private static func notificationBaseline(_ summary: BridgeSystemSummaryResult) -> NotificationBaseline {
        NotificationBaseline(
            exactPendingReview: summary.ledger.countsPartial ? nil : summary.ledger.counts.pendingReview,
            healthStatus: summary.health.status
        )
    }

    private func reloadAfterConflict(
        _ error: Error,
        factID: String,
        token: String,
        generation: Int
    ) async {
        guard acceptsResult(token: token, generation: generation) else { return }
        if case let CortexBridgeError.remote(code, _) = error, code == "conflict" || code == "stale_precondition" {
            try? await loadMemoryDetail(factID, token: token, generation: generation)
        }
        if acceptsResult(token: token, generation: generation) { present(error) }
    }

    private func present(_ error: Error) {
        if error is CancellationError { return }
        if let safe = error as? CortexBridgeError {
            notice = AppNotice(level: .error, message: safeMessage(safe))
            bridgeStateLogger.error("Foreground bridge operation failed: \(safe.diagnosticCode, privacy: .public)")
        } else {
            notice = AppNotice(
                level: .error,
                message: "Memory Cortex could not complete the operation. [MC-APP-002]"
            )
            bridgeStateLogger.error("Foreground bridge operation failed: MC-APP-002")
        }
    }

    private func safeMessage(_ error: CortexBridgeError) -> String {
        error.displayDescription
    }
}
