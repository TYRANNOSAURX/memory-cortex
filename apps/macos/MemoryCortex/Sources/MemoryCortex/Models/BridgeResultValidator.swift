import Foundation

enum BridgeResultValidator {
    static func validate(method: String, value: JSONValue) throws {
        try value.validateProtocolBudget()
        switch method {
        case BridgeMethod.hello:
            let object = try strictObject(value, required: ["protocol", "protocolVersion", "bridgeVersion", "profile", "spaces", "capabilities", "limitations"])
            guard object["protocol"] == .string(BridgeProtocolContract.name),
                  object["protocolVersion"] == .integer(Int64(BridgeProtocolContract.version)),
                  try stringArray(object["capabilities"]) == [
                      "spaces.sessions", "system.summary", "activity.recent", "memories.read",
                      "memories.versioned-write", "review.pending", "hygiene.preview",
                      "hygiene.atomic-single-fact",
                  ],
                  try stringArray(object["limitations"]) == [
                      "live-processing-unavailable", "atomic-merge-unavailable",
                  ]
            else { throw BridgeDecodingError.invalidEnvelope }
            try requireBoundedString(object["bridgeVersion"], minimum: 1, maximum: 64)
            try requireID(object["profile"])
            let spaces = try array(object["spaces"])
            guard (1...16).contains(spaces.count) else { throw BridgeDecodingError.invalidEnvelope }
            try spaces.forEach {
                let space = try strictObject($0, required: ["spaceHandle", "displayName"])
                try requireID(space["spaceHandle"])
                try requireBoundedString(space["displayName"], minimum: 1, maximum: 256)
            }
        case BridgeMethod.openSpace:
            let object = try strictObject(value, required: ["spaceSession", "space"])
            try requireToken(object["spaceSession"])
            let space = try strictObject(object["space"]!, required: ["displayName"])
            try requireBoundedString(space["displayName"], minimum: 1, maximum: 256)
        case BridgeMethod.closeSpace:
            let object = try strictObject(value, required: ["closed"])
            guard object["closed"] == .bool(true) else { throw BridgeDecodingError.invalidEnvelope }
        case BridgeMethod.systemSummary:
            try validateSummary(value)
        case BridgeMethod.recentActivity:
            let object = try strictObject(value, required: ["events", "windowStartSequence", "earlierEventsMayExist"])
            let events = try array(object["events"])
            guard events.count <= 100 else { throw BridgeDecodingError.invalidEnvelope }
            try events.forEach {
                let event = try strictObject($0, required: ["sequence", "kind", "factId", "entityId", "path", "attribute", "authority", "occurredAt"])
                try requirePositiveInteger(event["sequence"])
                try requireOneOf(event["kind"], ["memory.asserted", "memory.corrected", "memory.promoted", "memory.retracted"])
                try requireID(event["factId"])
                try requireID(event["entityId"])
                try requireBoundedString(event["path"], minimum: 1, maximum: 512)
                try requireBoundedString(event["attribute"], minimum: 1, maximum: 512)
                try requireOneOf(event["authority"], ["admin", "connector", "interactive", "session-miner"])
                try requireTimestamp(event["occurredAt"])
            }
            try requireInteger(object["windowStartSequence"], minimum: 0)
            try requireBoolean(object["earlierEventsMayExist"])
        case BridgeMethod.listMemories:
            let object = try strictObject(value, required: ["memories", "facets", "partial", "headRevision"], optional: ["nextCursor"])
            let memories = try array(object["memories"])
            guard memories.count <= 100 else { throw BridgeDecodingError.invalidEnvelope }
            try memories.forEach(validateFactSummary)
            try validateFacets(object["facets"]!)
            try requireOptionalCursor(object["nextCursor"])
            try requireBoolean(object["partial"])
            try requireNullableID(object["headRevision"])
        case BridgeMethod.searchMemories:
            let object = try strictObject(value, required: ["items", "partial", "warnings", "headRevision"])
            let items = try array(object["items"])
            guard items.count <= 100 else { throw BridgeDecodingError.invalidEnvelope }
            try items.forEach(validateSearchItem)
            try requireBoolean(object["partial"])
            let warnings = try stringArray(object["warnings"])
            guard warnings.count <= 16, warnings.allSatisfy({ $0.utf16.count <= 128 }) else { throw BridgeDecodingError.invalidEnvelope }
            try requireNullableID(object["headRevision"])
        case BridgeMethod.memoryDetail:
            let object = try strictObject(value, required: [
                "selectedFactId", "currentFactId", "headRevision", "isCurrent", "selected", "current",
                "history", "historyComplete", "provenance", "provenanceComplete",
            ])
            try validateFactDetail(object["selected"]!)
            try validateFactDetail(object["current"]!)
            try requireID(object["selectedFactId"])
            try requireID(object["currentFactId"])
            try requireNullableID(object["headRevision"])
            try requireBoolean(object["isCurrent"])
            let history = try array(object["history"])
            guard history.count <= 256 else { throw BridgeDecodingError.invalidEnvelope }
            try history.forEach(validateFactSummary)
            try requireBoolean(object["historyComplete"])
            let provenance = try array(object["provenance"])
            guard provenance.count <= 65 else { throw BridgeDecodingError.invalidEnvelope }
            try provenance.forEach {
                let item = try strictObject($0, required: ["factId", "kind", "sourceLabel", "observedAt", "parentFactId", "hasExternalReference"])
                try requireID(item["factId"])
                try requireOneOf(item["kind"], ["connector", "interactive", "promotion", "session"])
                try requireBoundedString(item["sourceLabel"], minimum: 1, maximum: 64)
                try requireTimestamp(item["observedAt"])
                try requireNullableID(item["parentFactId"])
                try requireBoolean(item["hasExternalReference"])
            }
            try requireBoolean(object["provenanceComplete"])
        case BridgeMethod.pendingReview:
            let object = try strictObject(value, required: ["candidates", "headRevision"], optional: ["nextCursor"])
            let candidates = try array(object["candidates"])
            guard candidates.count <= 100 else { throw BridgeDecodingError.invalidEnvelope }
            try candidates.forEach(validateFactSummary)
            try requireOptionalCursor(object["nextCursor"])
            try requireNullableID(object["headRevision"])
        case BridgeMethod.promoteMemory:
            try validateMutationPayload(value, expectedOperations: ["promote"])
        case BridgeMethod.correctMemory:
            try validateMutationPayload(value, expectedOperations: ["correct"])
        case BridgeMethod.retractMemory:
            try validateMutationPayload(value, expectedOperations: ["retract"])
        case BridgeMethod.hygieneCommit:
            try validateMutationPayload(value, expectedOperations: ["correct", "retract"])
        case BridgeMethod.hygienePropose:
            let object = try object(value)
            if object["scan"] != nil {
                guard Set(object.keys) == ["scan", "proposals"] else { throw BridgeDecodingError.invalidEnvelope }
                let scan = try strictObject(object["scan"]!, required: ["examined", "partial", "supportedChecks", "unsupportedChecks"])
                try requireInteger(scan["examined"], minimum: 0, maximum: 500)
                try requireBoolean(scan["partial"])
                guard try stringArray(scan["supportedChecks"]) == ["exact-value-duplicates"],
                      try stringArray(scan["unsupportedChecks"]) == [
                          "semantic-duplicates-require-model-policy",
                          "staleness-requires-domain-retention-policy",
                          "contradictions-require-domain-schema",
                      ]
                else { throw BridgeDecodingError.invalidEnvelope }
                let proposals = try array(object["proposals"])
                guard proposals.count <= 50 else { throw BridgeDecodingError.invalidEnvelope }
                try proposals.forEach(validateProposal)
            } else {
                try validateProposal(value)
            }
        case BridgeMethod.hygienePreview:
            let object = try strictObject(value, required: [
                "proposalId", "action", "createdAt", "baseRevision", "affectedFactIds", "commitSupported",
                "stale", "before", "after", "confirmationToken",
            ], optional: ["commitBlockCode", "duplicateProof"])
            try validateProposalFields(object)
            try requireBoolean(object["stale"])
            let before = try array(object["before"])
            guard (1...2).contains(before.count) else { throw BridgeDecodingError.invalidEnvelope }
            try before.forEach(validateFactSummary)
            try validateHygieneAfter(object["after"]!)
            try requireToken(object["confirmationToken"])
        default:
            throw BridgeDecodingError.invalidEnvelope
        }
    }

    static func validateMutationPayload(
        _ value: JSONValue,
        expectedOperations: Set<String> = ["correct", "promote", "retract"]
    ) throws {
        let object = try strictObject(value, required: [
            "operation", "status", "previousFactId", "currentFactId", "headRevision", "chainSequence",
        ])
        guard case let .string(operation)? = object["operation"], expectedOperations.contains(operation) else {
            throw BridgeDecodingError.invalidEnvelope
        }
        try requireOneOf(object["status"], ["applied", "duplicate", "idempotent-replay"])
        try requireID(object["previousFactId"])
        try requireNullableID(object["currentFactId"])
        try requireID(object["headRevision"])
        if object["chainSequence"] != .null { try requirePositiveInteger(object["chainSequence"]) }
    }

    private static func validateSummary(_ value: JSONValue) throws {
        let object = try strictObject(value, required: ["updatedAt", "space", "runtime", "health", "indexes", "ledger", "observation"])
        try requireTimestamp(object["updatedAt"])
        let space = try strictObject(object["space"]!, required: ["displayName"])
        try requireBoundedString(space["displayName"], minimum: 1, maximum: 256)
        let runtime = try strictObject(object["runtime"]!, required: ["profile", "semantic", "reconciliationRequired"])
        try requireID(runtime["profile"])
        try requireBoolean(runtime["semantic"])
        try requireBoolean(runtime["reconciliationRequired"])
        let health = try strictObject(object["health"]!, required: ["protocolVersion", "status", "components"])
        guard health["protocolVersion"] == .integer(1) else { throw BridgeDecodingError.invalidEnvelope }
        try requireOneOf(health["status"], ["healthy", "degraded", "unavailable"])
        let components = try array(health["components"])
        guard components.count <= 128 else { throw BridgeDecodingError.invalidEnvelope }
        try components.forEach {
            let component = try strictObject($0, required: ["name", "status", "code"])
            try requireID(component["name"])
            try requireOneOf(component["status"], ["healthy", "degraded", "unavailable"])
            try requireMachineCode(component["code"])
        }
        let indexes = try strictObject(object["indexes"]!, required: ["protocolVersion", "status", "lexical", "vector", "code"])
        guard indexes["protocolVersion"] == .integer(1) else { throw BridgeDecodingError.invalidEnvelope }
        try requireOneOf(indexes["status"], ["ready", "degraded", "unavailable"])
        let lexical = try strictObject(indexes["lexical"]!, required: ["status", "code"])
        try requireOneOf(lexical["status"], ["ready", "degraded", "unavailable"])
        try requireMachineCode(lexical["code"])
        if indexes["vector"] != .null {
            let vector = try strictObject(indexes["vector"]!, required: ["model", "dimensions", "metric", "generation", "visibility"])
            try requireID(vector["model"])
            try requirePositiveInteger(vector["dimensions"])
            guard vector["metric"] == .string("cosine") else { throw BridgeDecodingError.invalidEnvelope }
            try requireInteger(vector["generation"], minimum: 0)
            try requireOneOf(vector["visibility"], ["immediate", "eventual"])
        }
        try requireMachineCode(indexes["code"])
        let ledger = try strictObject(object["ledger"]!, required: ["head", "counts", "countsPartial"])
        let head = try strictObject(ledger["head"]!, required: ["sequence", "revision", "hash"])
        try requireInteger(head["sequence"], minimum: 0)
        try requireNullableID(head["revision"])
        try requireNullableID(head["hash"])
        let counts = try strictObject(ledger["counts"]!, required: ["factVersions", "currentMemories", "pendingReview", "retractedMemories"])
        try requireInteger(counts["factVersions"], minimum: 0)
        try requireInteger(counts["currentMemories"], minimum: 0)
        try requireInteger(counts["pendingReview"], minimum: 0)
        try requireInteger(counts["retractedMemories"], minimum: 0)
        try requireBoolean(ledger["countsPartial"])
        let observation = try strictObject(object["observation"]!, required: ["mode", "liveProcessingAvailable", "activeMcpSessions"])
        guard observation["mode"] == .string("recent-ledger-only"),
              observation["liveProcessingAvailable"] == .bool(false),
              observation["activeMcpSessions"] == .null
        else { throw BridgeDecodingError.invalidEnvelope }
    }

    private static func validateFactSummary(_ value: JSONValue) throws {
        let object = try strictObject(value, required: [
            "factId", "entityId", "path", "attribute", "valueType", "valueHash", "valuePreview", "valuePreviewTruncated",
            "authority", "confidence", "validAt", "assertedAt", "provenanceKind", "status", "revision",
        ])
        try requireID(object["factId"])
        try requireID(object["entityId"])
        try requireBoundedString(object["path"], minimum: 1, maximum: 512)
        try requireBoundedString(object["attribute"], minimum: 1, maximum: 512)
        try requireOneOf(object["authority"], ["admin", "connector", "interactive", "session-miner"])
        try requireOneOf(object["provenanceKind"], ["connector", "interactive", "promotion", "session"])
        try requireOneOf(object["status"], ["current", "retracted", "superseded"])
        if object["valueType"] != .null { try requireOneOf(object["valueType"], ["boolean", "json", "number", "string"]) }
        try requireHash(object["valueHash"])
        try requireBoundedString(object["valuePreview"], minimum: 0, maximum: 512)
        try requireBoolean(object["valuePreviewTruncated"])
        try requireNumber(object["confidence"], minimum: 0, maximum: 1)
        try requireNullableTimestamp(object["validAt"])
        try requireTimestamp(object["assertedAt"])
        try requirePositiveInteger(object["revision"])
    }

    private static func validateFactDetail(_ value: JSONValue) throws {
        let object = try strictObject(value, required: [
            "factId", "entityId", "path", "attribute", "valueType", "valueHash", "valuePreview", "valuePreviewTruncated",
            "authority", "confidence", "validAt", "assertedAt", "provenanceKind", "status", "revision",
            "value", "valueTruncated",
        ])
        try validateFactFields(object)
        if object["value"] != .null {
            let factValue = try strictObject(object["value"]!, required: ["type", "value"])
            try requireOneOf(factValue["type"], ["boolean", "json", "number", "string"])
            try object["value"]!.validateFactValueBudget()
        }
        try requireBoolean(object["valueTruncated"])
    }

    private static func validateFactFields(_ object: [String: JSONValue]) throws {
        try requireID(object["factId"])
        try requireID(object["entityId"])
        try requireBoundedString(object["path"], minimum: 1, maximum: 512)
        try requireBoundedString(object["attribute"], minimum: 1, maximum: 512)
        if object["valueType"] != .null { try requireOneOf(object["valueType"], ["boolean", "json", "number", "string"]) }
        try requireHash(object["valueHash"])
        try requireBoundedString(object["valuePreview"], minimum: 0, maximum: 512)
        try requireBoolean(object["valuePreviewTruncated"])
        try requireOneOf(object["authority"], ["admin", "connector", "interactive", "session-miner"])
        try requireNumber(object["confidence"], minimum: 0, maximum: 1)
        try requireNullableTimestamp(object["validAt"])
        try requireTimestamp(object["assertedAt"])
        try requireOneOf(object["provenanceKind"], ["connector", "interactive", "promotion", "session"])
        try requireOneOf(object["status"], ["current", "retracted", "superseded"])
        try requirePositiveInteger(object["revision"])
    }

    private static func validateSearchItem(_ value: JSONValue) throws {
        let object = try strictObject(value, required: [
            "documentId", "entityId", "title", "excerpt", "excerptTruncated", "sourceKind", "provenance",
            "provenancePartial", "matchKinds", "exactRank", "lexicalScore", "semanticRank", "semanticSimilarity",
        ])
        try requireID(object["documentId"])
        try requireNullableID(object["entityId"])
        try requireNullableBoundedString(object["title"], maximum: 512)
        try requireBoundedString(object["excerpt"], minimum: 0, maximum: 512)
        try requireBoolean(object["excerptTruncated"])
        try requireBoundedString(object["sourceKind"], minimum: 1, maximum: 128)
        let provenance = try array(object["provenance"])
        guard provenance.count <= 8 else { throw BridgeDecodingError.invalidEnvelope }
        try provenance.forEach {
            let item = try strictObject($0, required: ["kind", "observedAt", "parentFactId"])
            try requireOneOf(item["kind"], ["connector", "interactive", "promotion", "session"])
            try requireTimestamp(item["observedAt"])
            try requireNullableID(item["parentFactId"])
        }
        try requireBoolean(object["provenancePartial"])
        let matchKinds = try stringArray(object["matchKinds"])
        guard (1...2).contains(matchKinds.count),
              matchKinds.allSatisfy({ $0 == "exact" || $0 == "semantic" })
        else { throw BridgeDecodingError.invalidEnvelope }
        try requireNullablePositiveInteger(object["exactRank"])
        try requireNullableNumber(object["lexicalScore"])
        try requireNullablePositiveInteger(object["semanticRank"])
        try requireNullableNumber(object["semanticSimilarity"], minimum: -1, maximum: 1)
    }

    private static func validateFacets(_ value: JSONValue) throws {
        let object = try strictObject(value, required: ["scope", "authorities", "provenanceKinds", "valueTypes", "statuses"])
        guard object["scope"] == .string("page") else { throw BridgeDecodingError.invalidEnvelope }
        let authorities = try strictObject(object["authorities"]!, required: ["admin", "connector", "interactive", "session-miner"])
        let provenance = try strictObject(object["provenanceKinds"]!, required: ["connector", "interactive", "promotion", "session"])
        let valueTypes = try strictObject(object["valueTypes"]!, required: ["boolean", "json", "none", "number", "string"])
        let statuses = try strictObject(object["statuses"]!, required: ["current", "retracted", "superseded"])
        try [authorities, provenance, valueTypes, statuses].forEach { counts in
            try counts.values.forEach { try requireInteger($0, minimum: 0) }
        }
    }

    private static func validateProposal(_ value: JSONValue) throws {
        let object = try strictObject(value, required: [
            "proposalId", "action", "createdAt", "baseRevision", "affectedFactIds", "commitSupported",
        ], optional: ["commitBlockCode", "duplicateProof"])
        try validateProposalFields(object)
    }

    private static func validateProposalFields(_ object: [String: JSONValue]) throws {
        try requireID(object["proposalId"])
        try requireOneOf(object["action"], ["correct", "merge", "retract"])
        try requireTimestamp(object["createdAt"])
        try requireNullableID(object["baseRevision"])
        let affected = try array(object["affectedFactIds"])
        guard (1...2).contains(affected.count) else { throw BridgeDecodingError.invalidEnvelope }
        try affected.forEach { try requireID($0) }
        try requireBoolean(object["commitSupported"])
        if let block = object["commitBlockCode"], block != .string("merge-requires-atomic-ledger-command") {
            throw BridgeDecodingError.invalidEnvelope
        }
        if let duplicateProof = object["duplicateProof"] {
            let proof = try validateDuplicateProof(duplicateProof)
            guard object["action"] == .string("retract"),
                  object["commitSupported"] == .bool(true),
                  affected == [.string(proof.retracted.factId), .string(proof.retained.factId)]
            else { throw BridgeDecodingError.invalidEnvelope }
        }
    }

    private static func validateDuplicateProof(_ value: JSONValue) throws -> BridgeDuplicateProof {
        let object = try strictObject(value, required: ["retained", "retracted"])
        func binding(_ value: JSONValue) throws -> BridgeHygieneFactBinding {
            let object = try strictObject(value, required: ["factId", "revision", "valueHash"])
            try requireID(object["factId"])
            try requirePositiveInteger(object["revision"])
            try requireHash(object["valueHash"])
            guard case let .string(factID)? = object["factId"],
                  case let .integer(revision)? = object["revision"],
                  case let .string(valueHash)? = object["valueHash"]
            else { throw BridgeDecodingError.invalidEnvelope }
            return BridgeHygieneFactBinding(factId: factID, revision: revision, valueHash: valueHash)
        }
        let retained = try binding(object["retained"]!)
        let retracted = try binding(object["retracted"]!)
        guard retained.factId != retracted.factId,
              retained.valueHash == retracted.valueHash
        else { throw BridgeDecodingError.invalidEnvelope }
        return BridgeDuplicateProof(retained: retained, retracted: retracted)
    }

    private static func validateHygieneAfter(_ value: JSONValue) throws {
        let object = try object(value)
        switch object["kind"] {
        case .string("correction"):
            let after = try strictObject(value, required: ["kind", "valueType", "valuePreview", "confidence", "validAt"])
            try requireOneOf(after["valueType"], ["boolean", "json", "number", "string"])
            try requireBoundedString(after["valuePreview"], minimum: 0, maximum: 512)
            try requireNumber(after["confidence"], minimum: 0, maximum: 1)
            try requireNullableTimestamp(after["validAt"])
        case .string("retraction"):
            let after = try strictObject(value, required: ["kind", "reason"])
            try requireBoundedString(after["reason"], minimum: 1, maximum: 512)
        case .string("merge"):
            let after = try strictObject(value, required: ["kind", "atomicLedgerCommandRequired", "sourceFactId", "targetFactId"])
            guard after["atomicLedgerCommandRequired"] == .bool(true) else { throw BridgeDecodingError.invalidEnvelope }
            try requireID(after["sourceFactId"])
            try requireID(after["targetFactId"])
        default:
            throw BridgeDecodingError.invalidEnvelope
        }
    }

    private static func object(_ value: JSONValue) throws -> [String: JSONValue] {
        guard case let .object(object) = value else { throw BridgeDecodingError.invalidEnvelope }
        return object
    }

    private static func array(_ value: JSONValue?) throws -> [JSONValue] {
        guard case let .array(array) = value else { throw BridgeDecodingError.invalidEnvelope }
        return array
    }

    private static func stringArray(_ value: JSONValue?) throws -> [String] {
        try array(value).map {
            guard case let .string(string) = $0 else { throw BridgeDecodingError.invalidEnvelope }
            return string
        }
    }

    private static func requireBoundedString(_ value: JSONValue?, minimum: Int, maximum: Int) throws {
        guard case let .string(string)? = value,
              string.utf16.count >= minimum,
              string.utf16.count <= maximum
        else {
            throw BridgeDecodingError.invalidEnvelope
        }
    }

    private static func requireNullableBoundedString(_ value: JSONValue?, maximum: Int) throws {
        guard let value else { throw BridgeDecodingError.invalidEnvelope }
        if value == .null { return }
        try requireBoundedString(value, minimum: 0, maximum: maximum)
    }

    private static func requireID(_ value: JSONValue?) throws {
        guard case let .string(string)? = value,
              string == string.trimmingCharacters(in: .whitespacesAndNewlines),
              !string.isEmpty,
              string.utf16.count <= 512
        else { throw BridgeDecodingError.invalidEnvelope }
    }

    private static func requireHash(_ value: JSONValue?) throws {
        guard case let .string(hash)? = value,
              hash.range(of: #"^sha256:[a-f0-9]{64}$"#, options: .regularExpression) != nil
        else { throw BridgeDecodingError.invalidEnvelope }
    }

    private static func requireNullableID(_ value: JSONValue?) throws {
        guard let value else { throw BridgeDecodingError.invalidEnvelope }
        if value == .null { return }
        try requireID(value)
    }

    private static func requireOneOf(_ value: JSONValue?, _ allowed: Set<String>) throws {
        guard case let .string(string)? = value, allowed.contains(string) else {
            throw BridgeDecodingError.invalidEnvelope
        }
    }

    private static func requirePositiveInteger(_ value: JSONValue?) throws {
        try requireInteger(value, minimum: 1)
    }

    private static func requireNullablePositiveInteger(_ value: JSONValue?) throws {
        guard let value else { throw BridgeDecodingError.invalidEnvelope }
        if value == .null { return }
        try requirePositiveInteger(value)
    }

    private static func requireInteger(_ value: JSONValue?, minimum: Int64, maximum: Int64 = 9_007_199_254_740_991) throws {
        guard case let .integer(number)? = value, (minimum...maximum).contains(number) else {
            throw BridgeDecodingError.invalidEnvelope
        }
    }

    private static func requireNumber(_ value: JSONValue?, minimum: Double = -.greatestFiniteMagnitude, maximum: Double = .greatestFiniteMagnitude) throws {
        let number: Double
        switch value {
        case let .integer(integer)?: number = Double(integer)
        case let .number(double)?: number = double
        default: throw BridgeDecodingError.invalidEnvelope
        }
        guard number.isFinite, (minimum...maximum).contains(number) else { throw BridgeDecodingError.invalidEnvelope }
    }

    private static func requireNullableNumber(_ value: JSONValue?, minimum: Double = -.greatestFiniteMagnitude, maximum: Double = .greatestFiniteMagnitude) throws {
        guard let value else { throw BridgeDecodingError.invalidEnvelope }
        if value == .null { return }
        try requireNumber(value, minimum: minimum, maximum: maximum)
    }

    private static func requireBoolean(_ value: JSONValue?) throws {
        guard case .bool? = value else { throw BridgeDecodingError.invalidEnvelope }
    }

    private static func requireTimestamp(_ value: JSONValue?) throws {
        guard case let .string(string)? = value,
              BridgeTimestamp.isValid(string)
        else { throw BridgeDecodingError.invalidEnvelope }
    }

    private static func requireNullableTimestamp(_ value: JSONValue?) throws {
        guard let value else { throw BridgeDecodingError.invalidEnvelope }
        if value == .null { return }
        try requireTimestamp(value)
    }

    private static func requireMachineCode(_ value: JSONValue?) throws {
        guard case let .string(code)? = value,
              code.range(of: #"^[a-z0-9][a-z0-9._:-]{0,127}$"#, options: .regularExpression) != nil
        else { throw BridgeDecodingError.invalidEnvelope }
    }

    private static func requireOptionalCursor(_ value: JSONValue?) throws {
        guard let value else { return }
        try requireBoundedString(value, minimum: 1, maximum: 128)
    }

    private static func requireToken(_ value: JSONValue?) throws {
        guard case let .string(token)? = value,
              token.range(of: #"^[A-Za-z0-9_-]{32,256}$"#, options: .regularExpression) != nil
        else { throw BridgeDecodingError.invalidEnvelope }
    }
}
