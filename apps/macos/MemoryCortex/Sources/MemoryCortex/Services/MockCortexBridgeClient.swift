import Foundation

/// Deterministic bridge for SwiftUI previews and tests. The production app
/// composition never selects or falls back to this implementation.
actor MockCortexBridgeClient: CortexBridgeClient {
    private let encoder = BridgeCoding.encoder()
    private let decoder = BridgeCoding.decoder()
    private var continuation: AsyncStream<BridgeEvent>.Continuation?
    private var sessions: [String: String] = [:]
    private var systemSummary = SampleData.summary
    private var recentActivity = SampleData.activity
    private var memoryListsBySpace: [String: BridgeMemoryListResult] = [:]
    private var hygieneScan = SampleData.hygiene
    private var hygieneProposals: [String: BridgeHygieneProposal] = [:]
    private var suspendNextMethod: String?
    private var suspensionContinuation: CheckedContinuation<Void, Never>?
    private var shouldSuspendNextStop = false
    private var stopSuspensionContinuation: CheckedContinuation<Void, Never>?
    private var requiredExpectedRevisions: [String: String] = [:]
    private(set) var suspendedMethod: String?
    private(set) var stopIsSuspended = false
    private(set) var requests: [BridgeRequest] = []
    var failure: CortexBridgeError?

    func setSystemSummary(_ summary: BridgeSystemSummaryResult) {
        systemSummary = summary
    }

    func setRecentActivity(_ activity: BridgeActivityResult) {
        recentActivity = activity
    }

    func setFailure(_ error: CortexBridgeError?) {
        failure = error
    }

    func setMemoryList(_ list: BridgeMemoryListResult, forSpaceHandle spaceHandle: String) {
        memoryListsBySpace[spaceHandle] = list
    }

    func setHygieneScan(_ scan: BridgeHygieneScanResult) {
        hygieneScan = scan
    }

    func suspendNextRequest(method: String) {
        suspendNextMethod = method
    }

    func requireExpectedRevision(_ revision: String, for method: String) {
        requiredExpectedRevisions[method] = revision
    }

    func suspendNextStop() {
        shouldSuspendNextStop = true
    }

    func resumeSuspendedStop() {
        stopSuspensionContinuation?.resume()
        stopSuspensionContinuation = nil
    }

    func resumeSuspendedRequest() {
        suspensionContinuation?.resume()
        suspensionContinuation = nil
    }

    func connect() async throws -> BridgeHelloResult {
        if let failure { throw failure }
        return SampleData.hello
    }

    func openSpace(spaceHandle: String) async throws -> BridgeOpenSpaceResult {
        if let failure { throw failure }
        guard let space = SampleData.hello.spaces.first(where: { $0.spaceHandle == spaceHandle }) else {
            throw CortexBridgeError.remote(code: "not_found", retryable: false)
        }
        let token = String(repeating: spaceHandle == SampleData.hello.spaces[0].spaceHandle ? "s" : "t", count: 43)
        sessions[token] = spaceHandle
        return BridgeOpenSpaceResult(spaceSession: token, space: .init(displayName: space.displayName))
    }

    func closeSpace(sessionToken: String) async { sessions.removeValue(forKey: sessionToken) }

    func scopedRequest(method: String, sessionToken: String, params: JSONValue) async throws -> JSONValue {
        if let failure { throw failure }
        guard let spaceHandle = sessions[sessionToken] else { throw CortexBridgeError.notConnected }
        requests.append(BridgeRequest(
            id: UUID().uuidString,
            version: BridgeProtocolContract.version,
            method: method,
            spaceSession: sessionToken,
            params: params
        ))
        if suspendNextMethod == method {
            suspendNextMethod = nil
            suspendedMethod = method
            await withCheckedContinuation { suspensionContinuation = $0 }
            suspendedMethod = nil
        }
        if let requiredRevision = requiredExpectedRevisions[method],
           object(params)?["expectedRevision"] != .string(requiredRevision)
        {
            throw CortexBridgeError.remote(code: "conflict", retryable: false)
        }

        switch method {
        case BridgeMethod.systemSummary:
            return try encode(systemSummary, method: method)
        case BridgeMethod.recentActivity:
            return try encode(recentActivity, method: method)
        case BridgeMethod.listMemories:
            return try encode(memoryListsBySpace[spaceHandle] ?? SampleData.list, method: method)
        case BridgeMethod.searchMemories:
            return try encode(BridgeSearchResult(
                items: [],
                partial: false,
                warnings: [],
                headRevision: "revision-synthetic"
            ), method: method)
        case BridgeMethod.memoryDetail:
            return try encode(SampleData.detail, method: method)
        case BridgeMethod.pendingReview:
            return try encode(SampleData.pending, method: method)
        case BridgeMethod.hygienePropose:
            guard let parameters = object(params), case let .string(action)? = parameters["action"] else {
                throw CortexBridgeError.malformedMessage
            }
            if action == "scan" { return try encode(hygieneScan, method: method) }
            guard action == "retract", case let .string(factID)? = parameters["factId"] else {
                throw CortexBridgeError.remote(code: "operation_not_supported", retryable: false)
            }
            guard let duplicateProof = duplicateProof(parameters["duplicateProof"]),
                  duplicateProof.retracted.factId == factID
            else { throw CortexBridgeError.malformedMessage }
            let proposal = BridgeHygieneProposal(
                proposalId: "proposal:mock-retract-\(hygieneProposals.count + 1)",
                action: "retract",
                createdAt: SampleData.now,
                baseRevision: "revision-synthetic",
                affectedFactIds: [factID, duplicateProof.retained.factId],
                commitSupported: true,
                commitBlockCode: nil,
                duplicateProof: duplicateProof
            )
            hygieneProposals[proposal.proposalId] = proposal
            return try encode(proposal, method: method)
        case BridgeMethod.hygienePreview:
            guard let parameters = object(params), case let .string(proposalID)? = parameters["proposalId"] else {
                throw CortexBridgeError.malformedMessage
            }
            if proposalID == SampleData.hygienePreview.proposalId {
                return try encode(SampleData.hygienePreview, method: method)
            }
            guard let proposal = hygieneProposals[proposalID],
                  let factID = proposal.affectedFactIds.first,
                  let fact = SampleData.hygienePreview.before.first(where: { $0.factId == factID }),
                  let retainedID = proposal.duplicateProof?.retained.factId,
                  let retained = SampleData.hygienePreview.before.first(where: { $0.factId == retainedID })
            else { throw CortexBridgeError.remote(code: "not_found", retryable: false) }
            return try encode(BridgeHygienePreviewResult(
                proposalId: proposal.proposalId,
                action: proposal.action,
                createdAt: proposal.createdAt,
                baseRevision: proposal.baseRevision,
                affectedFactIds: proposal.affectedFactIds,
                commitSupported: true,
                commitBlockCode: nil,
                duplicateProof: proposal.duplicateProof,
                stale: false,
                before: [fact, retained],
                after: .object([
                    "kind": .string("retraction"),
                    "reason": .string("Exact duplicate; the user chose the matching memory to remain current in Clean Up."),
                ]),
                confirmationToken: String(repeating: "r", count: 43)
            ), method: method)
        case BridgeMethod.correctMemory:
            return try encode(SampleData.mutation, method: method)
        case BridgeMethod.retractMemory, BridgeMethod.promoteMemory:
            return try encode(BridgeMutationResult(
                operation: method == BridgeMethod.retractMemory ? "retract" : "promote",
                status: "applied",
                previousFactId: SampleData.fact.factId,
                currentFactId: "fact-synthetic-next",
                headRevision: "revision-next",
                chainSequence: 12_843
            ), method: method)
        case BridgeMethod.hygieneCommit:
            guard let parameters = object(params), case let .string(proposalID)? = parameters["proposalId"],
                  let proposal = hygieneProposals.removeValue(forKey: proposalID),
                  let factID = proposal.affectedFactIds.first
            else { throw CortexBridgeError.remote(code: "operation_not_supported", retryable: false) }
            return try encode(BridgeMutationResult(
                operation: "retract",
                status: "applied",
                previousFactId: factID,
                currentFactId: factID,
                headRevision: "revision-next",
                chainSequence: 12_843
            ), method: method)
        default:
            throw CortexBridgeError.remote(code: "method_not_found", retryable: false)
        }
    }

    func events() -> AsyncStream<BridgeEvent> {
        let pair = AsyncStream<BridgeEvent>.makeStream(bufferingPolicy: .bufferingNewest(100))
        continuation?.finish()
        continuation = pair.continuation
        return pair.stream
    }

    func emit(_ event: BridgeEvent) {
        guard let token = event.spaceSession, sessions[token] != nil else { return }
        continuation?.yield(event)
    }

    func stop() async {
        if shouldSuspendNextStop {
            shouldSuspendNextStop = false
            stopIsSuspended = true
            await withCheckedContinuation { stopSuspensionContinuation = $0 }
            stopIsSuspended = false
        }
        sessions.removeAll()
        suspensionContinuation?.resume()
        suspensionContinuation = nil
        continuation?.finish()
        continuation = nil
    }

    private func encode<T: Encodable>(_ value: T, method: String) throws -> JSONValue {
        normalize(try decoder.decode(JSONValue.self, from: encoder.encode(value)), method: method)
    }

    /// Swift's synthesized Encodable omits nil optionals. Protocol v1 uses
    /// explicit null for required-nullable fields, so the mock restores those
    /// keys instead of weakening the production validator.
    private func normalize(_ value: JSONValue, method: String) -> JSONValue {
        guard case var .object(root) = value else { return value }
        switch method {
        case BridgeMethod.systemSummary:
            if case var .object(indexes)? = root["indexes"] {
                if indexes["vector"] == nil { indexes["vector"] = .null }
                root["indexes"] = .object(indexes)
            }
            if case var .object(ledger)? = root["ledger"], case var .object(head)? = ledger["head"] {
                if head["revision"] == nil { head["revision"] = .null }
                if head["hash"] == nil { head["hash"] = .null }
                ledger["head"] = .object(head)
                root["ledger"] = .object(ledger)
            }
            if case var .object(observation)? = root["observation"] {
                if observation["activeMcpSessions"] == nil { observation["activeMcpSessions"] = .null }
                root["observation"] = .object(observation)
            }
        case BridgeMethod.listMemories:
            root["memories"] = normalizeFacts(root["memories"])
            if root["headRevision"] == nil { root["headRevision"] = .null }
        case BridgeMethod.searchMemories:
            if case let .array(items)? = root["items"] {
                root["items"] = .array(items.map(normalizeSearchItem))
            }
            if root["headRevision"] == nil { root["headRevision"] = .null }
        case BridgeMethod.memoryDetail:
            if let selected = root["selected"] { root["selected"] = normalizeFact(selected, detail: true) }
            if let current = root["current"] { root["current"] = normalizeFact(current, detail: true) }
            root["history"] = normalizeFacts(root["history"])
            if case let .array(items)? = root["provenance"] {
                root["provenance"] = .array(items.map { item in
                    guard case var .object(object) = item else { return item }
                    if object["parentFactId"] == nil { object["parentFactId"] = .null }
                    return .object(object)
                })
            }
            if root["headRevision"] == nil { root["headRevision"] = .null }
        case BridgeMethod.pendingReview:
            root["candidates"] = normalizeFacts(root["candidates"])
            if root["headRevision"] == nil { root["headRevision"] = .null }
        case BridgeMethod.hygienePropose:
            if case let .array(proposals)? = root["proposals"] {
                root["proposals"] = .array(proposals.map(normalizeProposal))
            } else {
                root = object(normalizeProposal(.object(root))) ?? root
            }
        case BridgeMethod.hygienePreview:
            if root["baseRevision"] == nil { root["baseRevision"] = .null }
            root["before"] = normalizeFacts(root["before"])
        case BridgeMethod.correctMemory, BridgeMethod.retractMemory, BridgeMethod.promoteMemory, BridgeMethod.hygieneCommit:
            if root["currentFactId"] == nil { root["currentFactId"] = .null }
            if root["chainSequence"] == nil { root["chainSequence"] = .null }
        default:
            break
        }
        return .object(root)
    }

    private func normalizeFacts(_ value: JSONValue?) -> JSONValue? {
        guard case let .array(facts)? = value else { return value }
        return .array(facts.map { normalizeFact($0, detail: false) })
    }

    private func normalizeFact(_ value: JSONValue, detail: Bool) -> JSONValue {
        guard case var .object(object) = value else { return value }
        if object["valueType"] == nil { object["valueType"] = .null }
        if object["validAt"] == nil { object["validAt"] = .null }
        if detail, object["value"] == nil { object["value"] = .null }
        return .object(object)
    }

    private func normalizeSearchItem(_ value: JSONValue) -> JSONValue {
        guard case var .object(object) = value else { return value }
        for key in ["entityId", "title", "exactRank", "lexicalScore", "semanticRank", "semanticSimilarity"] where object[key] == nil {
            object[key] = .null
        }
        if case let .array(items)? = object["provenance"] {
            object["provenance"] = .array(items.map { item in
                guard case var .object(provenance) = item else { return item }
                if provenance["parentFactId"] == nil { provenance["parentFactId"] = .null }
                return .object(provenance)
            })
        }
        return .object(object)
    }

    private func normalizeProposal(_ value: JSONValue) -> JSONValue {
        guard case var .object(object) = value else { return value }
        if object["baseRevision"] == nil { object["baseRevision"] = .null }
        return .object(object)
    }

    private func object(_ value: JSONValue) -> [String: JSONValue]? {
        guard case let .object(object) = value else { return nil }
        return object
    }

    private func duplicateProof(_ value: JSONValue?) -> BridgeDuplicateProof? {
        guard case let .object(proof)? = value,
              let retained = hygieneBinding(proof["retained"]),
              let retracted = hygieneBinding(proof["retracted"]),
              retained.factId != retracted.factId,
              retained.valueHash == retracted.valueHash
        else { return nil }
        return BridgeDuplicateProof(retained: retained, retracted: retracted)
    }

    private func hygieneBinding(_ value: JSONValue?) -> BridgeHygieneFactBinding? {
        guard case let .object(binding)? = value,
              case let .string(factID)? = binding["factId"],
              case let .integer(revision)? = binding["revision"], revision > 0,
              case let .string(valueHash)? = binding["valueHash"]
        else { return nil }
        return BridgeHygieneFactBinding(factId: factID, revision: revision, valueHash: valueHash)
    }
}
