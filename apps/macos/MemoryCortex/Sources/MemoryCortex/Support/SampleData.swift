import Foundation

enum SampleData {
    static let now = Date()
    static let sessionToken = String(repeating: "s", count: 43)

    static let hello = BridgeHelloResult(
        protocol: BridgeProtocolContract.name,
        protocolVersion: 1,
        bridgeVersion: "1.0.0",
        profile: "exact-only",
        spaces: [
            .init(spaceHandle: "opaque-synthetic-a", displayName: "Personal"),
            .init(spaceHandle: "opaque-synthetic-b", displayName: "Studio"),
        ],
        capabilities: [
            "spaces.sessions", "system.summary", "activity.recent", "memories.read",
            "memories.versioned-write", "review.pending", "hygiene.preview",
            "hygiene.atomic-single-fact",
        ],
        limitations: ["live-processing-unavailable", "atomic-merge-unavailable"]
    )

    static let openSpace = BridgeOpenSpaceResult(
        spaceSession: sessionToken,
        space: .init(displayName: "Personal")
    )

    static let fact = BridgeFactSummary(
        factId: "fact-synthetic-1",
        entityId: "memory-cortex",
        path: "/architecture/native-companion",
        attribute: "delivery",
        valueType: "string",
        valueHash: "sha256:" + String(repeating: "1", count: 64),
        valuePreview: "Ship the companion as a native menu-bar application using a versioned stdio bridge.",
        valuePreviewTruncated: false,
        authority: .interactive,
        confidence: 1,
        validAt: nil,
        assertedAt: now.addingTimeInterval(-240),
        provenanceKind: "interactive",
        status: "current",
        revision: 12_842
    )

    static let secondFact = BridgeFactSummary(
        factId: "fact-synthetic-2",
        entityId: "operator-preferences",
        path: "/design/principles",
        attribute: "activity-visualization",
        valueType: "string",
        valueHash: "sha256:" + String(repeating: "2", count: 64),
        valuePreview: "Every visual state must be backed by observable system activity.",
        valuePreviewTruncated: false,
        authority: .interactive,
        confidence: 1,
        validAt: nil,
        assertedAt: now.addingTimeInterval(-940),
        provenanceKind: "interactive",
        status: "current",
        revision: 12_841
    )

    static let cleanupFactA = BridgeFactSummary(
        factId: "fact-synthetic-cleanup-a",
        entityId: "project:apollo",
        path: "/imports/legacy/status",
        attribute: "status",
        valueType: "string",
        valueHash: "sha256:" + String(repeating: "a", count: 64),
        valuePreview: "Active",
        valuePreviewTruncated: false,
        authority: .connector,
        confidence: 0.9,
        validAt: nil,
        assertedAt: now.addingTimeInterval(-3_600),
        provenanceKind: "connector",
        status: "current",
        revision: 12_800
    )

    static let cleanupFactB = BridgeFactSummary(
        factId: "fact-synthetic-cleanup-b",
        entityId: cleanupFactA.entityId,
        path: "/projects/apollo/status",
        attribute: cleanupFactA.attribute,
        valueType: cleanupFactA.valueType,
        valueHash: cleanupFactA.valueHash,
        valuePreview: cleanupFactA.valuePreview,
        valuePreviewTruncated: false,
        authority: .interactive,
        confidence: 1,
        validAt: nil,
        assertedAt: now.addingTimeInterval(-600),
        provenanceKind: "interactive",
        status: "current",
        revision: 12_840
    )

    static let list = BridgeMemoryListResult(
        memories: [fact, secondFact],
        facets: .init(
            scope: "page",
            authorities: ["admin": 0, "connector": 0, "interactive": 2, "session-miner": 0],
            provenanceKinds: ["connector": 0, "interactive": 2, "promotion": 0, "session": 0],
            valueTypes: ["boolean": 0, "json": 0, "none": 0, "number": 0, "string": 2],
            statuses: ["current": 2, "retracted": 0, "superseded": 0]
        ),
        nextCursor: nil,
        partial: false,
        headRevision: "revision-synthetic"
    )

    static func detailFact(_ summary: BridgeFactSummary) -> BridgeFactDetail {
        BridgeFactDetail(
            factId: summary.factId,
            entityId: summary.entityId,
            path: summary.path,
            attribute: summary.attribute,
            valueType: summary.valueType,
            valueHash: summary.valueHash,
            valuePreview: summary.valuePreview,
            valuePreviewTruncated: summary.valuePreviewTruncated,
            authority: summary.authority,
            confidence: summary.confidence,
            validAt: summary.validAt,
            assertedAt: summary.assertedAt,
            provenanceKind: summary.provenanceKind,
            status: summary.status,
            revision: summary.revision,
            value: .init(type: .string, value: .string(summary.valuePreview)),
            valueTruncated: false
        )
    }

    static let detail = BridgeMemoryDetailResult(
        selectedFactId: fact.factId,
        currentFactId: fact.factId,
        headRevision: "revision-synthetic",
        isCurrent: true,
        selected: detailFact(fact),
        current: detailFact(fact),
        history: [fact],
        historyComplete: true,
        provenance: [
            .init(
                factId: fact.factId,
                kind: "interactive",
                sourceLabel: "Native app",
                observedAt: fact.assertedAt,
                parentFactId: nil,
                hasExternalReference: false
            ),
        ],
        provenanceComplete: true
    )

    static let pending = BridgePendingResult(
        candidates: [secondFact],
        nextCursor: nil,
        headRevision: "revision-synthetic"
    )

    static let activity = BridgeActivityResult(
        events: [
            .init(
                sequence: 12_842,
                kind: "memory.corrected",
                factId: fact.factId,
                entityId: fact.entityId,
                path: fact.path,
                attribute: fact.attribute,
                authority: fact.authority,
                occurredAt: fact.assertedAt
            ),
            .init(
                sequence: 12_841,
                kind: "memory.asserted",
                factId: secondFact.factId,
                entityId: secondFact.entityId,
                path: secondFact.path,
                attribute: secondFact.attribute,
                authority: secondFact.authority,
                occurredAt: secondFact.assertedAt
            ),
        ],
        windowStartSequence: 7_842,
        earlierEventsMayExist: true
    )

    static let summary = BridgeSystemSummaryResult(
        updatedAt: now,
        space: .init(displayName: "Personal"),
        runtime: .init(profile: "exact-only", semantic: false, reconciliationRequired: false),
        health: .init(
            protocolVersion: 1,
            status: "healthy",
            components: [
                .init(name: "ledger", status: "healthy", code: "ok"),
                .init(name: "lexical", status: "healthy", code: "ok"),
            ]
        ),
        indexes: .init(
            protocolVersion: 1,
            status: "ready",
            lexical: .init(status: "ready", code: "ready"),
            vector: nil,
            code: "ready"
        ),
        ledger: .init(
            head: .init(sequence: 12_842, revision: "revision-synthetic", hash: String(repeating: "c", count: 64)),
            counts: .init(factVersions: 14_290, currentMemories: 12_842, pendingReview: 1, retractedMemories: 42),
            countsPartial: false
        ),
        observation: .init(mode: "recent-ledger-only", liveProcessingAvailable: false, activeMcpSessions: nil)
    )

    static let hygiene = BridgeHygieneScanResult(
        scan: .init(
            examined: 2,
            partial: false,
            supportedChecks: ["exact-value-duplicates"],
            unsupportedChecks: [
                "semantic-duplicates-require-model-policy",
                "staleness-requires-domain-retention-policy",
                "contradictions-require-domain-schema",
            ]
        ),
        proposals: [
            .init(
                proposalId: "proposal:synthetic",
                action: "merge",
                createdAt: now,
                baseRevision: "revision-synthetic",
                affectedFactIds: [cleanupFactA.factId, cleanupFactB.factId],
                commitSupported: false,
                commitBlockCode: "merge-requires-atomic-ledger-command",
                duplicateProof: nil
            ),
        ]
    )

    static let hygienePreview = BridgeHygienePreviewResult(
        proposalId: hygiene.proposals[0].proposalId,
        action: "merge",
        createdAt: now,
        baseRevision: "revision-synthetic",
        affectedFactIds: [cleanupFactA.factId, cleanupFactB.factId],
        commitSupported: false,
        commitBlockCode: "merge-requires-atomic-ledger-command",
        duplicateProof: nil,
        stale: false,
        before: [cleanupFactA, cleanupFactB],
        after: .object([
            "kind": .string("merge"),
            "atomicLedgerCommandRequired": .bool(true),
            "sourceFactId": .string(cleanupFactA.factId),
            "targetFactId": .string(cleanupFactB.factId),
        ]),
        confirmationToken: String(repeating: "p", count: 43)
    )

    static let mutation = BridgeMutationResult(
        operation: "correct",
        status: "applied",
        previousFactId: fact.factId,
        currentFactId: "fact-synthetic-next",
        headRevision: "revision-next",
        chainSequence: 12_843
    )
}
