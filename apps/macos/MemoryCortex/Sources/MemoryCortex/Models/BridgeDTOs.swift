import Foundation

struct BridgeHelloResult: Codable, Equatable, Sendable {
    struct Space: Codable, Equatable, Sendable {
        let spaceHandle: String
        let displayName: String
    }

    let `protocol`: String
    let protocolVersion: Int
    let bridgeVersion: String
    let profile: String
    let spaces: [Space]
    let capabilities: [String]
    let limitations: [String]
}

struct BridgeOpenSpaceResult: Codable, Equatable, Sendable {
    struct Space: Codable, Equatable, Sendable { let displayName: String }
    let spaceSession: String
    let space: Space
}

struct BridgeCloseSpaceResult: Codable, Equatable, Sendable { let closed: Bool }

enum BridgeAuthority: String, Codable, Sendable {
    case admin
    case connector
    case interactive
    case sessionMiner = "session-miner"

    var displayName: String {
        switch self {
        case .admin: "Administrator"
        case .connector: "Connected source"
        case .interactive: "Added by you"
        case .sessionMiner: "Session suggestion"
        }
    }
}

struct BridgeFactValue: Codable, Equatable, Sendable {
    enum ValueType: String, Codable, Sendable { case string, number, boolean, json }
    let type: ValueType
    let value: JSONValue

    var displayValue: String {
        switch value {
        case let .string(value): return value
        case let .integer(value): return String(value)
        case let .number(value): return value.formatted()
        case let .bool(value): return value ? "true" : "false"
        case .null: return "null"
        case .array, .object:
            guard let data = try? JSONEncoder().encode(value),
                  let string = String(data: data, encoding: .utf8)
            else { return "Structured value" }
            return string
        }
    }
}

struct BridgeFactSummary: Codable, Equatable, Identifiable, Sendable {
    var id: String { factId }
    let factId: String
    let entityId: String
    let path: String
    let attribute: String
    let valueType: String?
    let valueHash: String
    let valuePreview: String
    let valuePreviewTruncated: Bool
    let authority: BridgeAuthority
    let confidence: Double
    let validAt: Date?
    let assertedAt: Date
    let provenanceKind: String
    let status: String
    let revision: Int64
}

struct BridgeFactDetail: Codable, Equatable, Sendable {
    let factId: String
    let entityId: String
    let path: String
    let attribute: String
    let valueType: String?
    let valueHash: String
    let valuePreview: String
    let valuePreviewTruncated: Bool
    let authority: BridgeAuthority
    let confidence: Double
    let validAt: Date?
    let assertedAt: Date
    let provenanceKind: String
    let status: String
    let revision: Int64
    let value: BridgeFactValue?
    let valueTruncated: Bool

    var summary: BridgeFactSummary {
        BridgeFactSummary(
            factId: factId,
            entityId: entityId,
            path: path,
            attribute: attribute,
            valueType: valueType,
            valueHash: valueHash,
            valuePreview: valuePreview,
            valuePreviewTruncated: valuePreviewTruncated,
            authority: authority,
            confidence: confidence,
            validAt: validAt,
            assertedAt: assertedAt,
            provenanceKind: provenanceKind,
            status: status,
            revision: revision
        )
    }
}

struct BridgeSystemSummaryResult: Codable, Equatable, Sendable {
    struct Space: Codable, Equatable, Sendable { let displayName: String }
    struct Runtime: Codable, Equatable, Sendable {
        let profile: String
        let semantic: Bool
        let reconciliationRequired: Bool
    }
    struct Health: Codable, Equatable, Sendable {
        struct Component: Codable, Equatable, Identifiable, Sendable {
            var id: String { name }
            let name: String
            let status: String
            let code: String
        }
        let protocolVersion: Int
        let status: String
        let components: [Component]
    }
    struct Indexes: Codable, Equatable, Sendable {
        struct Lexical: Codable, Equatable, Sendable { let status: String; let code: String }
        struct Vector: Codable, Equatable, Sendable {
            let model: String
            let dimensions: Int
            let metric: String
            let generation: Int64
            let visibility: String
        }
        let protocolVersion: Int
        let status: String
        let lexical: Lexical
        let vector: Vector?
        let code: String
    }
    struct Ledger: Codable, Equatable, Sendable {
        struct Head: Codable, Equatable, Sendable {
            let sequence: Int64
            let revision: String?
            let hash: String?
        }
        struct Counts: Codable, Equatable, Sendable {
            let factVersions: Int
            let currentMemories: Int
            let pendingReview: Int
            let retractedMemories: Int
        }
        let head: Head
        let counts: Counts
        let countsPartial: Bool
    }
    struct Observation: Codable, Equatable, Sendable {
        let mode: String
        let liveProcessingAvailable: Bool
        let activeMcpSessions: Int?
    }

    let updatedAt: Date
    let space: Space
    let runtime: Runtime
    let health: Health
    let indexes: Indexes
    let ledger: Ledger
    let observation: Observation
}

struct BridgeActivityResult: Codable, Equatable, Sendable {
    struct Event: Codable, Equatable, Identifiable, Sendable {
        var id: Int64 { sequence }
        let sequence: Int64
        let kind: String
        let factId: String
        let entityId: String
        let path: String
        let attribute: String
        let authority: BridgeAuthority
        let occurredAt: Date
    }
    let events: [Event]
    let windowStartSequence: Int64
    let earlierEventsMayExist: Bool
}

struct BridgeMemoryListResult: Codable, Equatable, Sendable {
    struct Facets: Codable, Equatable, Sendable {
        let scope: String
        let authorities: [String: Int]
        let provenanceKinds: [String: Int]
        let valueTypes: [String: Int]
        let statuses: [String: Int]
    }
    let memories: [BridgeFactSummary]
    let facets: Facets
    let nextCursor: String?
    let partial: Bool
    let headRevision: String?
}

struct BridgeMemoryDetailResult: Codable, Equatable, Sendable {
    struct Provenance: Codable, Equatable, Identifiable, Sendable {
        var id: String { "\(factId):\(kind):\(observedAt.timeIntervalSince1970)" }
        let factId: String
        let kind: String
        let sourceLabel: String
        let observedAt: Date
        let parentFactId: String?
        let hasExternalReference: Bool
    }
    let selectedFactId: String
    let currentFactId: String
    let headRevision: String?
    let isCurrent: Bool
    let selected: BridgeFactDetail
    let current: BridgeFactDetail
    let history: [BridgeFactSummary]
    let historyComplete: Bool
    let provenance: [Provenance]
    let provenanceComplete: Bool
}

struct BridgePendingResult: Codable, Equatable, Sendable {
    let candidates: [BridgeFactSummary]
    let nextCursor: String?
    let headRevision: String?
}

struct BridgeSearchResult: Codable, Equatable, Sendable {
    struct Provenance: Codable, Equatable, Sendable {
        let kind: String
        let observedAt: Date
        let parentFactId: String?
    }
    struct Item: Codable, Equatable, Identifiable, Sendable {
        var id: String { documentId }
        let documentId: String
        let entityId: String?
        let title: String?
        let excerpt: String
        let excerptTruncated: Bool
        let sourceKind: String
        let provenance: [Provenance]
        let provenancePartial: Bool
        let matchKinds: [String]
        let exactRank: Int?
        let lexicalScore: Double?
        let semanticRank: Int?
        let semanticSimilarity: Double?
    }
    let items: [Item]
    let partial: Bool
    let warnings: [String]
    let headRevision: String?
}

struct BridgeHygieneScanResult: Codable, Equatable, Sendable {
    struct Scan: Codable, Equatable, Sendable {
        let examined: Int
        let partial: Bool
        let supportedChecks: [String]
        let unsupportedChecks: [String]
    }
    let scan: Scan
    let proposals: [BridgeHygieneProposal]
}

struct BridgeHygieneProposal: Codable, Equatable, Identifiable, Sendable {
    var id: String { proposalId }
    let proposalId: String
    let action: String
    let createdAt: Date
    let baseRevision: String?
    let affectedFactIds: [String]
    let commitSupported: Bool
    let commitBlockCode: String?
    let duplicateProof: BridgeDuplicateProof?
}

struct BridgeHygieneFactBinding: Codable, Equatable, Sendable {
    let factId: String
    let revision: Int64
    let valueHash: String
}

struct BridgeDuplicateProof: Codable, Equatable, Sendable {
    let retained: BridgeHygieneFactBinding
    let retracted: BridgeHygieneFactBinding
}

struct BridgeHygienePreviewResult: Codable, Equatable, Sendable {
    let proposalId: String
    let action: String
    let createdAt: Date
    let baseRevision: String?
    let affectedFactIds: [String]
    let commitSupported: Bool
    let commitBlockCode: String?
    let duplicateProof: BridgeDuplicateProof?
    let stale: Bool
    let before: [BridgeFactSummary]
    let after: JSONValue
    let confirmationToken: String
}

struct BridgeMutationResult: Codable, Equatable, Sendable {
    let operation: String
    let status: String
    let previousFactId: String
    let currentFactId: String?
    let headRevision: String
    let chainSequence: Int64?
}
