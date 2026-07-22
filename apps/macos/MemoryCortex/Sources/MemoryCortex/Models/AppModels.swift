import Foundation

enum ConnectionState: String, Codable, Sendable {
    case connecting
    case connected
    case offline
    case incompatible

    var label: String {
        switch self {
        case .connecting: "Connecting"
        case .connected: "Connected"
        case .offline: "Offline"
        case .incompatible: "Update required"
        }
    }
}

/// The state of the app's cross-process saved-memory watcher. This describes
/// observation of durable ledger commits only; it does not imply that the
/// engine can see in-flight model work or agent sessions.
enum LiveObservationState: Equatable, Sendable {
    case inactive
    case watching(lastCheckedAt: Date)
    case delayed(lastSuccessfulAt: Date?, diagnosticCode: String)
}

struct RecentActivityDigest: Equatable, Sendable {
    let changesToday: Int
    let changesTodayIsMinimum: Bool
    let latestChangeAt: Date?

    var changesTodayLabel: String {
        let suffix = changesTodayIsMinimum ? "+" : ""
        let noun = changesToday == 1 ? "change" : "changes"
        return "\(changesToday.formatted())\(suffix) \(noun) today"
    }
}

struct CorrectionDraft: Equatable, Sendable {
    var value: String
}

struct RetractionDraft: Equatable, Sendable {
    var reason = ""
}

/// Immutable evidence captured when a correction or retraction sheet opens.
/// A later refresh may replace the detail behind the sheet, but it must never
/// rewrite the fact or ledger revision the user actually reviewed.
struct MemoryMutationContext: Equatable, Identifiable, Sendable {
    let factId: String
    let headRevision: String
    let reviewedValue: String
    let reviewedValueType: BridgeFactValue.ValueType?

    var id: String { "\(factId):\(headRevision)" }

    init?(detail: BridgeMemoryDetailResult) {
        guard let headRevision = detail.headRevision else { return nil }
        factId = detail.currentFactId
        self.headRevision = headRevision
        reviewedValue = detail.current.value?.displayValue ?? "Retracted"
        reviewedValueType = detail.current.value?.type
    }
}

/// Immutable review-page evidence captured before promotion confirmation.
struct PromotionContext: Equatable, Identifiable, Sendable {
    let candidate: BridgeFactSummary
    let headRevision: String

    var id: String { "\(candidate.factId):\(headRevision)" }

    init?(candidate: BridgeFactSummary, headRevision: String?) {
        guard let headRevision else { return nil }
        self.candidate = candidate
        self.headRevision = headRevision
    }
}

/// The exact preview the operator acknowledged. A confirmation for one
/// proposal/token pair cannot authorize a different or newly loaded preview.
struct HygieneCommitContext: Equatable, Sendable {
    let proposalId: String
    let confirmationToken: String

    init(preview: BridgeHygienePreviewResult) {
        proposalId = preview.proposalId
        confirmationToken = preview.confirmationToken
    }

    func matches(_ preview: BridgeHygienePreviewResult) -> Bool {
        proposalId == preview.proposalId && confirmationToken == preview.confirmationToken
    }
}

enum MemoryAuthorityFilter: String, CaseIterable, Identifiable, Sendable {
    case all
    case interactive
    case admin
    case connector
    case sessionMiner = "session-miner"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: "Any source"
        case .interactive: "Added by me"
        case .admin: "Administrator"
        case .connector: "Connected sources"
        case .sessionMiner: "Session suggestions"
        }
    }

    var wireValue: String? { self == .all ? nil : rawValue }
}
