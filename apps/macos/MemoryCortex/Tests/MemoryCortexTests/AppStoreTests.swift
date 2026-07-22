import AppKit
import Foundation
import XCTest
@testable import MemoryCortex

@MainActor
final class AppStoreTests: XCTestCase {
    func testFieldLabelsReplaceStorageFormattingWithPlainLanguage() {
        XCTAssertEqual(SafeDisplay.fieldLabel("favorite_color"), "Favorite color")
        XCTAssertEqual(SafeDisplay.fieldLabel("work-project.status"), "Work project status")
        XCTAssertEqual(SafeDisplay.fieldLabel(""), "Memory")
    }

    func testProductionCompositionNeverUsesMockBridge() {
        XCTAssertTrue(AppComposition.productionBridge() is StdioCortexBridgeClient)
        XCTAssertFalse(AppComposition.productionBridge() is MockCortexBridgeClient)
    }

    func testPrivacyLockedLaunchMakesNoScopedRequestsAndClearsContent() async {
        let defaults = makeDefaults()
        defaults.set(true, forKey: "privacyLockEnabled")
        let bridge = MockCortexBridgeClient()
        let store = AppStore(
            bridge: bridge,
            authenticator: ImmediatePrivacyAuthenticator(),
            notificationDelivery: RecordingCortexNotificationDelivery(),
            defaults: defaults
        )

        await store.start()
        XCTAssertTrue(store.isPrivacyLocked)
        XCTAssertNil(store.summary)
        let lockedRequests = await bridge.requests
        XCTAssertTrue(lockedRequests.isEmpty)

        await store.unlockPrivacy()
        XCTAssertNotNil(store.summary)
        let unlockedRequests = await bridge.requests
        XCTAssertFalse(unlockedRequests.isEmpty)
        store.searchText = "private search text"
        store.lockPrivacy()
        XCTAssertNil(store.summary)
        XCTAssertNil(store.activity)
        XCTAssertNil(store.selectedMemory)
        XCTAssertEqual(store.searchText, "", "Locking must synchronously clear sensitive query text")
        await store.shutdown()
    }

    func testAuthorityFilterShapesBrowseAndSearchRequests() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.memories)
        await store.setMemoryAuthorityFilter(.connector)

        let browseRequests = await bridge.requests
        let browse = try XCTUnwrap(browseRequests.last(where: { $0.method == BridgeMethod.listMemories }))
        let browseParams = try object(browse.params)
        let browseFilters = try object(try XCTUnwrap(browseParams["filters"]))
        XCTAssertEqual(browseFilters["authorities"], .array([.string("connector")]))

        store.searchText = "local storage"
        await store.searchMemories()
        let searchRequests = await bridge.requests
        let search = try XCTUnwrap(searchRequests.last(where: { $0.method == BridgeMethod.searchMemories }))
        let searchParams = try object(search.params)
        let searchFilters = try object(try XCTUnwrap(searchParams["filters"]))
        XCTAssertEqual(searchFilters["authorities"], .array([.string("connector")]))
        await store.shutdown()
    }

    func testCorrectionUsesCurrentFactAndExpectedHeadRevisionWithoutReason() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.memories)
        let context = try XCTUnwrap(store.selectedMemory.flatMap(MemoryMutationContext.init(detail:)))
        let corrected = await store.correctMemory(CorrectionDraft(value: "A corrected value"), context: context)
        XCTAssertTrue(corrected)

        let correctionRequests = await bridge.requests
        let request = try XCTUnwrap(correctionRequests.last(where: { $0.method == BridgeMethod.correctMemory }))
        let params = try object(request.params)
        XCTAssertEqual(params["factId"], .string(SampleData.detail.currentFactId))
        XCTAssertEqual(params["expectedRevision"], .string(try XCTUnwrap(SampleData.detail.headRevision)))
        XCTAssertNil(params["reason"])
        XCTAssertEqual(
            params["value"],
            .object(["type": .string("string"), "value": .string("A corrected value")])
        )
        await store.shutdown()
    }

    func testCorrectionAndRetractionKeepSheetPreconditionsAfterLedgerMoves() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.memories)
        let context = try XCTUnwrap(store.selectedMemory.flatMap(MemoryMutationContext.init(detail:)))
        XCTAssertEqual(context.reviewedValue, SampleData.detail.current.value?.displayValue)

        await bridge.requireExpectedRevision("revision-after-sheet-open", for: BridgeMethod.correctMemory)
        let corrected = await store.correctMemory(CorrectionDraft(value: "stale edit"), context: context)
        XCTAssertFalse(corrected, "A moved ledger head must conflict instead of silently rebinding the sheet")
        var requests = await bridge.requests
        var request = try XCTUnwrap(requests.last(where: { $0.method == BridgeMethod.correctMemory }))
        var params = try object(request.params)
        XCTAssertEqual(params["factId"], .string(context.factId))
        XCTAssertEqual(params["expectedRevision"], .string(context.headRevision))

        await bridge.requireExpectedRevision("revision-after-sheet-open", for: BridgeMethod.retractMemory)
        let retracted = await store.retractMemory(reason: "No longer true", context: context)
        XCTAssertFalse(retracted, "Retraction must retain the reviewed revision and receive a conflict")
        requests = await bridge.requests
        request = try XCTUnwrap(requests.last(where: { $0.method == BridgeMethod.retractMemory }))
        params = try object(request.params)
        XCTAssertEqual(params["factId"], .string(context.factId))
        XCTAssertEqual(params["expectedRevision"], .string(context.headRevision))
        XCTAssertEqual(store.notice?.message, CortexBridgeError.remote(code: "conflict", retryable: false).displayDescription)
        await store.shutdown()
    }

    func testPromotionConfirmationKeepsCapturedPageRevision() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.review)
        let pending = try XCTUnwrap(store.pendingReview)
        let candidate = try XCTUnwrap(pending.candidates.first)
        let context = try XCTUnwrap(PromotionContext(candidate: candidate, headRevision: pending.headRevision))

        await bridge.requireExpectedRevision("revision-after-confirmation-open", for: BridgeMethod.promoteMemory)
        let promoted = await store.promote(context)
        XCTAssertFalse(promoted)
        let requests = await bridge.requests
        let request = try XCTUnwrap(requests.last(where: { $0.method == BridgeMethod.promoteMemory }))
        let params = try object(request.params)
        XCTAssertEqual(params["factId"], .string(candidate.factId))
        XCTAssertEqual(params["expectedRevision"], .string(context.headRevision))
        XCTAssertEqual(store.notice?.message, CortexBridgeError.remote(code: "conflict", retryable: false).displayDescription)
        await store.shutdown()
    }

    func testCleanupSelectionClearsPreviewSynchronouslyAndOldAcknowledgementCannotCommit() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.cleanup)
        let proposal = try XCTUnwrap(store.hygieneScan?.proposals.first)
        XCTAssertNotNil(store.hygienePreview)

        store.selectProposal(proposal)
        XCTAssertNil(store.hygienePreview, "Row selection must clear the old preview before asynchronous loading starts")
        await store.previewHygiene(proposal)
        XCTAssertEqual(store.hygienePreview?.proposalId, proposal.proposalId)

        let first = supportedPreview(proposalID: "proposal-one", tokenCharacter: "a")
        let second = supportedPreview(proposalID: "proposal-two", tokenCharacter: "b")
        let acknowledgement = HygieneCommitContext(preview: first)
        store.hygienePreview = second
        let before = await bridge.requests.filter { $0.method == BridgeMethod.hygieneCommit }.count
        let committed = await store.commitSupportedHygienePreview(context: acknowledgement)
        XCTAssertFalse(committed)
        let after = await bridge.requests.filter { $0.method == BridgeMethod.hygieneCommit }.count
        XCTAssertEqual(after, before, "An acknowledgement for another preview must not reach the bridge")
        await store.shutdown()
    }

    func testSidebarHidesCountsBackedByPartialScans() {
        let exact = summary(pending: 7, partial: false, health: "healthy")
        let partial = summary(pending: 7, partial: true, health: "healthy")
        XCTAssertEqual(SidebarBadge.count(for: .review, summary: exact, hygieneScan: nil), 7)
        XCTAssertEqual(SidebarBadge.count(for: .review, summary: partial, hygieneScan: nil), 0)

        let partialHygiene = BridgeHygieneScanResult(
            scan: .init(
                examined: SampleData.hygiene.scan.examined,
                partial: true,
                supportedChecks: SampleData.hygiene.scan.supportedChecks,
                unsupportedChecks: SampleData.hygiene.scan.unsupportedChecks
            ),
            proposals: SampleData.hygiene.proposals
        )
        XCTAssertEqual(SidebarBadge.count(for: .cleanup, summary: nil, hygieneScan: SampleData.hygiene), 1)
        XCTAssertEqual(SidebarBadge.count(for: .cleanup, summary: nil, hygieneScan: partialHygiene), 0)
    }

    func testDismissCleanupSuggestionIsLocalOnly() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.cleanup)
        let proposal = try XCTUnwrap(store.hygieneScan?.proposals.first)
        let before = await bridge.requests.filter(Self.isMutationRequest).count

        await store.dismissHygieneProposalFromScan(proposal.proposalId)

        XCTAssertTrue(store.hygieneScan?.proposals.isEmpty == true)
        XCTAssertNil(store.hygienePreview)
        let after = await bridge.requests.filter(Self.isMutationRequest).count
        XCTAssertEqual(after, before)
        XCTAssertTrue(store.notice?.message.contains("No memory changed") == true)
        await store.shutdown()
    }

    func testCleanupDuplicateChoiceBuildsRetractionPreviewBeforeConfirmedCommit() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.cleanup)
        let pair = try XCTUnwrap(store.hygienePreview?.before)
        XCTAssertEqual(pair.count, 2)

        let prepared = await store.prepareDuplicateRetraction(
            keepFactID: pair[0].factId,
            stopUsingFactID: pair[1].factId
        )
        XCTAssertTrue(prepared)
        let decision = try XCTUnwrap(store.hygieneDecisionPreview)
        XCTAssertEqual(decision.action, "retract")
        XCTAssertEqual(decision.affectedFactIds, [pair[1].factId, pair[0].factId])
        XCTAssertEqual(decision.duplicateProof?.retained.factId, pair[0].factId)
        XCTAssertEqual(decision.duplicateProof?.retracted.factId, pair[1].factId)

        var requests = await bridge.requests
        let retractionProposal = try XCTUnwrap(requests.last(where: {
            guard $0.method == BridgeMethod.hygienePropose,
                  case let .object(params) = $0.params else { return false }
            return params["action"] == .string("retract")
        }))
        let proposalParams = try object(retractionProposal.params)
        XCTAssertEqual(proposalParams["factId"], .string(pair[1].factId))
        let proof = try object(try XCTUnwrap(proposalParams["duplicateProof"]))
        let retained = try object(try XCTUnwrap(proof["retained"]))
        let retracted = try object(try XCTUnwrap(proof["retracted"]))
        XCTAssertEqual(retained["revision"], .integer(pair[0].revision))
        XCTAssertEqual(retained["valueHash"], .string(pair[0].valueHash))
        XCTAssertEqual(retracted["revision"], .integer(pair[1].revision))
        XCTAssertEqual(retracted["valueHash"], .string(pair[1].valueHash))
        XCTAssertFalse(requests.contains(where: { $0.method == BridgeMethod.hygieneCommit }))

        let committed = await store.commitSupportedHygienePreview(
            context: HygieneCommitContext(preview: decision)
        )
        XCTAssertTrue(committed)
        requests = await bridge.requests
        let commit = try XCTUnwrap(requests.last(where: { $0.method == BridgeMethod.hygieneCommit }))
        let commitParams = try object(commit.params)
        XCTAssertEqual(commitParams["proposalId"], .string(decision.proposalId))
        XCTAssertTrue(store.notice?.message.contains("audit history remain") == true)
        await store.shutdown()
    }

    func testCleanupRejectsAnUnscopedPairBeforeCreatingRetractionProposal() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.cleanup)
        let proposalID = try XCTUnwrap(store.selectedProposalID)
        store.hygienePreview = BridgeHygienePreviewResult(
            proposalId: proposalID,
            action: "merge",
            createdAt: SampleData.now,
            baseRevision: "revision-synthetic",
            affectedFactIds: [SampleData.fact.factId, SampleData.secondFact.factId],
            commitSupported: false,
            commitBlockCode: "merge-requires-atomic-ledger-command",
            duplicateProof: nil,
            stale: false,
            before: [SampleData.fact, SampleData.secondFact],
            after: .object([
                "kind": .string("merge"),
                "atomicLedgerCommandRequired": .bool(true),
                "sourceFactId": .string(SampleData.fact.factId),
                "targetFactId": .string(SampleData.secondFact.factId),
            ]),
            confirmationToken: String(repeating: "u", count: 43)
        )
        let before = await bridge.requests.count
        let prepared = await store.prepareDuplicateRetraction(
            keepFactID: SampleData.fact.factId,
            stopUsingFactID: SampleData.secondFact.factId
        )
        XCTAssertFalse(prepared)
        let after = await bridge.requests.count
        XCTAssertEqual(after, before)
        XCTAssertNil(store.hygieneDecisionPreview)
        await store.shutdown()
    }

    func testCleanupRejectsEqualTruncatedPreviewsWhenCompleteValueHashesDiffer() async throws {
        let (store, bridge) = makeStore()
        await store.start()
        await store.selectDestination(.cleanup)
        let proposalID = try XCTUnwrap(store.selectedProposalID)
        let identicalPrefix = String(repeating: "x", count: 512)
        let first = cleanupFact(
            from: SampleData.cleanupFactA,
            valuePreview: identicalPrefix,
            valueHash: "sha256:" + String(repeating: "a", count: 64)
        )
        let second = cleanupFact(
            from: SampleData.cleanupFactB,
            valuePreview: identicalPrefix,
            valueHash: "sha256:" + String(repeating: "b", count: 64)
        )
        store.hygienePreview = BridgeHygienePreviewResult(
            proposalId: proposalID,
            action: "merge",
            createdAt: SampleData.now,
            baseRevision: "revision-synthetic",
            affectedFactIds: [first.factId, second.factId],
            commitSupported: false,
            commitBlockCode: "merge-requires-atomic-ledger-command",
            duplicateProof: nil,
            stale: false,
            before: [first, second],
            after: .object([
                "kind": .string("merge"),
                "atomicLedgerCommandRequired": .bool(true),
                "sourceFactId": .string(first.factId),
                "targetFactId": .string(second.factId),
            ]),
            confirmationToken: String(repeating: "v", count: 43)
        )
        let before = await bridge.requests.count
        let prepared = await store.prepareDuplicateRetraction(
            keepFactID: first.factId,
            stopUsingFactID: second.factId
        )
        XCTAssertFalse(prepared)
        let after = await bridge.requests.count
        XCTAssertEqual(after, before)
        XCTAssertNil(store.hygieneDecisionPreview)
        await store.shutdown()
    }

    func testCleanupDifferentChoicePersistsAndCanBeRestored() async throws {
        let defaults = makeDefaults()
        let firstBridge = MockCortexBridgeClient()
        let firstStore = AppStore(
            bridge: firstBridge,
            authenticator: ImmediatePrivacyAuthenticator(),
            notificationDelivery: RecordingCortexNotificationDelivery(),
            defaults: defaults
        )
        await firstStore.start()
        await firstStore.selectDestination(.cleanup)
        let proposal = try XCTUnwrap(firstStore.selectedProposal)
        await firstStore.deferCleanupSuggestion(proposal, as: .differentMemories)
        XCTAssertTrue(firstStore.hygieneScan?.proposals.isEmpty == true)
        await firstStore.shutdown()

        let secondBridge = MockCortexBridgeClient()
        let secondStore = AppStore(
            bridge: secondBridge,
            authenticator: ImmediatePrivacyAuthenticator(),
            notificationDelivery: RecordingCortexNotificationDelivery(),
            defaults: defaults
        )
        await secondStore.start()
        await secondStore.selectDestination(.cleanup)
        XCTAssertTrue(secondStore.hygieneScan?.proposals.isEmpty == true)
        XCTAssertEqual(secondStore.hiddenCleanupSuggestionCount, 1)

        await secondStore.restoreHiddenCleanupSuggestions()
        XCTAssertEqual(secondStore.hygieneScan?.proposals.count, 1)
        XCTAssertEqual(secondStore.hiddenCleanupSuggestionCount, 0)
        await secondStore.shutdown()
    }

    func testCleanupFailureAndEmptyResultsHaveExplicitStates() async {
        let (store, bridge) = makeStore()
        await store.start()
        await bridge.setFailure(.remote(code: "temporarily_unavailable", retryable: true))
        await store.selectDestination(.cleanup)
        XCTAssertEqual(store.cleanupScanState, .failed)
        XCTAssertNil(store.hygieneScan)
        XCTAssertNil(store.hygienePreview)

        await bridge.setFailure(nil)
        await bridge.setHygieneScan(BridgeHygieneScanResult(
            scan: .init(
                examined: 25,
                partial: false,
                supportedChecks: ["exact-value-duplicates"],
                unsupportedChecks: SampleData.hygiene.scan.unsupportedChecks
            ),
            proposals: []
        ))
        await store.refreshCurrentDestination()
        XCTAssertEqual(store.cleanupScanState, .ready)
        XCTAssertTrue(store.hygieneScan?.proposals.isEmpty == true)
        XCTAssertFalse(store.cleanupPreviewIsLoading)
        await store.shutdown()
    }

    func testNotificationsUseBaselineExactCountsAndHealthTransitionsOnly() async {
        let defaults = makeDefaults()
        let bridge = MockCortexBridgeClient()
        let notifier = RecordingCortexNotificationDelivery()
        let store = AppStore(
            bridge: bridge,
            authenticator: ImmediatePrivacyAuthenticator(),
            notificationDelivery: notifier,
            defaults: defaults
        )
        await store.start()
        await store.setNotificationsEnabled(true)
        let initialNotifications = await notifier.notifications
        XCTAssertTrue(initialNotifications.isEmpty, "Enabling must establish a baseline without notifying")

        await bridge.setSystemSummary(summary(pending: 2, partial: false, health: "healthy"))
        await store.pollNotificationSummary()
        let reviewNotifications = await notifier.notifications.map(\.kind)
        XCTAssertEqual(reviewNotifications, [.reviewQueueIncreased])

        await bridge.setSystemSummary(summary(pending: 2, partial: false, health: "degraded"))
        await store.pollNotificationSummary()
        let degradedNotifications = await notifier.notifications.map(\.kind)
        XCTAssertEqual(degradedNotifications, [.reviewQueueIncreased, .healthDegraded])

        await bridge.setSystemSummary(summary(pending: 20, partial: true, health: "degraded"))
        await store.pollNotificationSummary()
        let partialNotificationCount = await notifier.notifications.count
        XCTAssertEqual(partialNotificationCount, 2, "Partial counts must never trigger queue notifications")

        let requestsBeforeLock = await bridge.requests.count
        store.enablePrivacyLock()
        await store.pollNotificationSummary()
        let requestsAfterLock = await bridge.requests.count
        XCTAssertEqual(requestsAfterLock, requestsBeforeLock, "Locked polling must make zero scoped requests")
        await store.shutdown()
    }

    func testLiveSnapshotObservesCrossProcessLedgerAdvanceWithoutToast() async {
        let (store, bridge) = makeStore()
        await store.start()
        let eventTime = Date()
        let updatedActivity = BridgeActivityResult(
            events: [
                .init(
                    sequence: 12_843,
                    kind: "memory.asserted",
                    factId: "fact-external-1",
                    entityId: "external-tool",
                    path: "/external/commit",
                    attribute: "status",
                    authority: .interactive,
                    occurredAt: eventTime
                ),
            ],
            windowStartSequence: 12_843,
            earlierEventsMayExist: false
        )
        await bridge.setSystemSummary(summary(
            pending: 1,
            partial: false,
            health: "healthy",
            sequence: 12_843
        ))
        await bridge.setRecentActivity(updatedActivity)

        await store.pollLiveSnapshot()

        XCTAssertEqual(store.summary?.ledger.head.sequence, 12_843)
        XCTAssertEqual(store.activity?.events.first?.sequence, updatedActivity.events.first?.sequence)
        XCTAssertEqual(store.recentActivityDigest.changesToday, 1)
        XCTAssertEqual(
            store.recentActivityDigest.latestChangeAt?.timeIntervalSince1970 ?? 0,
            eventTime.timeIntervalSince1970,
            accuracy: 0.001
        )
        if case .watching = store.liveObservationState {
            // Expected measured watcher state.
        } else {
            XCTFail("A successful live snapshot must publish a watching state")
        }
        XCTAssertNil(store.notice, "Background observation must not create success or error toast noise")
        await store.shutdown()
    }

    func testLiveSnapshotIsSingleFlightAndFailureUsesSafeDiagnosticCode() async {
        let (store, bridge) = makeStore()
        await store.start()
        await bridge.suspendNextRequest(method: BridgeMethod.recentActivity)

        let firstPoll = Task { await store.pollLiveSnapshot() }
        await waitForSuspension(BridgeMethod.recentActivity, bridge: bridge)
        let requestsDuringFirstPoll = await bridge.requests.count
        await store.pollLiveSnapshot()
        let requestsAfterSecondPoll = await bridge.requests.count
        XCTAssertEqual(requestsAfterSecondPoll, requestsDuringFirstPoll)

        await bridge.resumeSuspendedRequest()
        await firstPoll.value
        await bridge.setFailure(.requestTimedOut)
        await store.pollLiveSnapshot()

        guard case let .delayed(_, code) = store.liveObservationState else {
            return XCTFail("A failed live snapshot must publish a delayed state")
        }
        XCTAssertEqual(code, "MC-BRIDGE-004")
        XCTAssertNil(store.notice, "A repeating background failure must not create a toast")
        await store.shutdown()
    }

    func testActiveMainWindowStartsAndStopsAutomaticWatcher() async {
        let (store, bridge) = makeStore()
        await store.start()
        let requestsBeforeActivation = await bridge.requests.filter { $0.method == BridgeMethod.recentActivity }.count

        store.setMainWindowObservationActive(true)
        for _ in 0..<1_000 {
            let count = await bridge.requests.filter { $0.method == BridgeMethod.recentActivity }.count
            if count > requestsBeforeActivation { break }
            await Task.yield()
        }
        let requestsAfterActivation = await bridge.requests.filter { $0.method == BridgeMethod.recentActivity }.count
        XCTAssertGreaterThan(requestsAfterActivation, requestsBeforeActivation)
        if case .watching = store.liveObservationState {
            // Expected after the immediate activation poll.
        } else {
            XCTFail("The visible-window monitor did not publish a watching state")
        }

        store.setMainWindowObservationActive(false)
        XCTAssertEqual(store.liveObservationState, .inactive)
        await store.shutdown()
    }

    func testClosingWindowDuringInFlightSummaryCannotResurrectWatcher() async {
        let (store, bridge) = makeStore()
        await store.start()
        await bridge.setRecentActivity(BridgeActivityResult(
            events: [
                .init(
                    sequence: 12_843,
                    kind: "memory.asserted",
                    factId: "fact-external-in-flight",
                    entityId: "external-tool",
                    path: "/external/commit",
                    attribute: "status",
                    authority: .interactive,
                    occurredAt: Date()
                ),
            ],
            windowStartSequence: 12_843,
            earlierEventsMayExist: false
        ))
        await bridge.setSystemSummary(summary(
            pending: 1,
            partial: false,
            health: "healthy",
            sequence: 12_843
        ))
        await bridge.suspendNextRequest(method: BridgeMethod.systemSummary)

        store.setMainWindowObservationActive(true)
        await waitForSuspension(BridgeMethod.systemSummary, bridge: bridge)
        store.setMainWindowObservationActive(false)
        XCTAssertEqual(store.liveObservationState, .inactive)

        await bridge.resumeSuspendedRequest()
        for _ in 0..<1_000 {
            if await bridge.suspendedMethod == nil { break }
            await Task.yield()
        }
        await Task.yield()
        XCTAssertEqual(
            store.liveObservationState,
            .inactive,
            "A cancelled in-flight poll must not overwrite the stopped watcher state"
        )
        await store.shutdown()
    }

    func testDelayedReadFromPreviousSpaceCannotOverwriteReplacementSpace() async {
        let (store, bridge) = makeStore()
        await bridge.setMemoryList(memoryList([SampleData.fact]), forSpaceHandle: SampleData.hello.spaces[0].spaceHandle)
        await bridge.setMemoryList(memoryList([SampleData.secondFact]), forSpaceHandle: SampleData.hello.spaces[1].spaceHandle)
        await store.start()
        await bridge.suspendNextRequest(method: BridgeMethod.listMemories)

        let oldRead = Task { await store.selectDestination(.memories) }
        await waitForSuspension(BridgeMethod.listMemories, bridge: bridge)
        await store.switchSpace(to: SampleData.hello.spaces[1].spaceHandle)
        XCTAssertEqual(store.memoryPage?.memories.first?.factId, SampleData.secondFact.factId)

        await bridge.resumeSuspendedRequest()
        await oldRead.value
        XCTAssertEqual(store.memoryPage?.memories.first?.factId, SampleData.secondFact.factId)
        await store.shutdown()
    }

    func testDelayedMutationFromPreviousSpaceCannotReloadOrPublishNotice() async {
        let (store, bridge) = makeStore()
        await bridge.setMemoryList(memoryList([SampleData.fact]), forSpaceHandle: SampleData.hello.spaces[0].spaceHandle)
        await bridge.setMemoryList(memoryList([SampleData.secondFact]), forSpaceHandle: SampleData.hello.spaces[1].spaceHandle)
        await store.start()
        await store.selectDestination(.memories)
        let context = try! XCTUnwrap(store.selectedMemory.flatMap(MemoryMutationContext.init(detail:)))
        await bridge.suspendNextRequest(method: BridgeMethod.correctMemory)

        let correction = Task {
            await store.correctMemory(CorrectionDraft(value: "Old-space correction"), context: context)
        }
        await waitForSuspension(BridgeMethod.correctMemory, bridge: bridge)
        await store.switchSpace(to: SampleData.hello.spaces[1].spaceHandle)
        let detailCountBeforeResume = await bridge.requests.filter { $0.method == BridgeMethod.memoryDetail }.count

        await bridge.resumeSuspendedRequest()
        let correctionApplied = await correction.value
        XCTAssertFalse(correctionApplied)
        let detailCountAfterResume = await bridge.requests.filter { $0.method == BridgeMethod.memoryDetail }.count
        XCTAssertEqual(detailCountAfterResume, detailCountBeforeResume)
        XCTAssertNotEqual(store.notice?.level, .success)
        XCTAssertEqual(store.memoryPage?.memories.first?.factId, SampleData.secondFact.factId)
        await store.shutdown()
    }

    func testTerminationGateAwaitsOneShutdownAcrossRepeatedQuitRequests() async {
        let coordinator = CountingShutdownCoordinator()
        let delegate = MemoryCortexAppDelegate(shutdownCoordinator: coordinator)
        let replied = expectation(description: "termination reply")
        let first = delegate.beginTermination { allowed in
            XCTAssertTrue(allowed)
            replied.fulfill()
        }
        let repeated = delegate.beginTermination { _ in XCTFail("Repeated quit must not create another reply task") }
        XCTAssertEqual(first, .terminateLater)
        XCTAssertEqual(repeated, .terminateLater)
        await fulfillment(of: [replied], timeout: 1)
        let shutdownCount = await coordinator.count
        XCTAssertEqual(shutdownCount, 1)
    }

    private func makeStore() -> (AppStore, MockCortexBridgeClient) {
        let bridge = MockCortexBridgeClient()
        return (
            AppStore(
                bridge: bridge,
                authenticator: ImmediatePrivacyAuthenticator(),
                notificationDelivery: RecordingCortexNotificationDelivery(),
                defaults: makeDefaults()
            ),
            bridge
        )
    }

    private func makeDefaults() -> UserDefaults {
        let suite = "MemoryCortexTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    private func object(_ value: JSONValue) throws -> [String: JSONValue] {
        guard case let .object(object) = value else { throw BridgeDecodingError.invalidEnvelope }
        return object
    }

    private static func isMutationRequest(_ request: BridgeRequest) -> Bool {
        [BridgeMethod.correctMemory, BridgeMethod.retractMemory, BridgeMethod.promoteMemory, BridgeMethod.hygieneCommit]
            .contains(request.method)
    }

    private func summary(
        pending: Int,
        partial: Bool,
        health: String,
        sequence: Int64 = SampleData.summary.ledger.head.sequence
    ) -> BridgeSystemSummaryResult {
        let source = SampleData.summary
        return BridgeSystemSummaryResult(
            updatedAt: source.updatedAt.addingTimeInterval(60),
            space: source.space,
            runtime: source.runtime,
            health: .init(protocolVersion: 1, status: health, components: source.health.components),
            indexes: source.indexes,
            ledger: .init(
                head: .init(sequence: sequence, revision: source.ledger.head.revision, hash: source.ledger.head.hash),
                counts: .init(
                    factVersions: source.ledger.counts.factVersions,
                    currentMemories: source.ledger.counts.currentMemories,
                    pendingReview: pending,
                    retractedMemories: source.ledger.counts.retractedMemories
                ),
                countsPartial: partial
            ),
            observation: source.observation
        )
    }

    private func memoryList(_ memories: [BridgeFactSummary]) -> BridgeMemoryListResult {
        BridgeMemoryListResult(
            memories: memories,
            facets: SampleData.list.facets,
            nextCursor: nil,
            partial: false,
            headRevision: "revision-synthetic"
        )
    }

    private func supportedPreview(proposalID: String, tokenCharacter: Character) -> BridgeHygienePreviewResult {
        BridgeHygienePreviewResult(
            proposalId: proposalID,
            action: "retract",
            createdAt: SampleData.now,
            baseRevision: "revision-synthetic",
            affectedFactIds: [SampleData.fact.factId],
            commitSupported: true,
            commitBlockCode: nil,
            duplicateProof: nil,
            stale: false,
            before: [SampleData.fact],
            after: .object(["kind": .string("retraction"), "reason": .string("Duplicate exact fact")]),
            confirmationToken: String(repeating: String(tokenCharacter), count: 43)
        )
    }

    private func cleanupFact(
        from source: BridgeFactSummary,
        valuePreview: String,
        valueHash: String
    ) -> BridgeFactSummary {
        BridgeFactSummary(
            factId: source.factId,
            entityId: source.entityId,
            path: source.path,
            attribute: source.attribute,
            valueType: source.valueType,
            valueHash: valueHash,
            valuePreview: valuePreview,
            valuePreviewTruncated: true,
            authority: source.authority,
            confidence: source.confidence,
            validAt: source.validAt,
            assertedAt: source.assertedAt,
            provenanceKind: source.provenanceKind,
            status: source.status,
            revision: source.revision
        )
    }

    private func waitForSuspension(_ method: String, bridge: MockCortexBridgeClient) async {
        for _ in 0..<1_000 {
            if await bridge.suspendedMethod == method { return }
            await Task.yield()
        }
        XCTFail("Timed out waiting for suspended \(method) request")
    }
}

private actor CountingShutdownCoordinator: AppShutdownCoordinating {
    private(set) var count = 0
    func shutdown() async { count += 1 }
}
