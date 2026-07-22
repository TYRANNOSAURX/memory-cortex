import Foundation

enum JSONValue: Codable, Equatable, Sendable {
    case string(String)
    case integer(Int64)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int64.self) {
            guard (-BridgeProtocolLimits.maximumSafeInteger...BridgeProtocolLimits.maximumSafeInteger).contains(value) else {
                throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsafe JSON integer")
            }
            self = .integer(value)
        } else if let value = try? container.decode(Double.self),
                  BridgeProtocolLimits.isSafeJSONNumber(value) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .string(value): try container.encode(value)
        case let .integer(value):
            guard (-BridgeProtocolLimits.maximumSafeInteger...BridgeProtocolLimits.maximumSafeInteger).contains(value) else {
                throw EncodingError.invalidValue(value, .init(codingPath: encoder.codingPath, debugDescription: "Unsafe JSON integer"))
            }
            try container.encode(value)
        case let .number(value):
            guard BridgeProtocolLimits.isSafeJSONNumber(value) else {
                throw EncodingError.invalidValue(value, .init(codingPath: encoder.codingPath, debugDescription: "Unsafe JSON number"))
            }
            try container.encode(value)
        case let .bool(value): try container.encode(value)
        case let .object(value): try container.encode(value)
        case let .array(value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }
}

struct BridgeRequest: Codable, Sendable {
    let id: String
    let version: Int
    let method: String
    let spaceSession: String?
    let params: JSONValue
}

struct BridgeFailurePayload: Codable, Error, Equatable, Sendable {
    let code: String
    let message: String
    let retryable: Bool

    init(code: String, message: String, retryable: Bool) {
        self.code = code
        self.message = message
        self.retryable = retryable
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        try requireExactKeys(container.allKeys, ["code", "message", "retryable"])
        code = try container.decode(String.self, forKey: "code")
        message = try container.decode(String.self, forKey: "message")
        retryable = try container.decode(Bool.self, forKey: "retryable")
        let allowed = [
            "conflict", "handshake_required", "internal", "invalid_request", "method_not_found", "not_found",
            "operation_not_supported", "session_required", "session_unavailable",
            "stale_precondition", "temporarily_unavailable",
        ]
        guard allowed.contains(code), !message.isEmpty, message.utf16.count <= 128 else {
            throw DecodingError.dataCorruptedError(
                forKey: DynamicCodingKey(stringValue: "code")!,
                in: container,
                debugDescription: "Invalid bridge error"
            )
        }
    }
}

struct BridgeResponse: Decodable, Sendable {
    let id: String
    let version: Int
    let result: JSONValue?
    let error: BridgeFailurePayload?

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        let hasResult = container.contains("result")
        let hasError = container.contains("error")
        guard hasResult != hasError else { throw BridgeDecodingError.invalidEnvelope }
        try requireExactKeys(container.allKeys, hasResult ? ["id", "version", "result"] : ["id", "version", "error"])
        id = try container.decode(String.self, forKey: "id")
        version = try container.decode(Int.self, forKey: "version")
        result = hasResult ? try container.decode(JSONValue.self, forKey: "result") : nil
        error = hasError ? try container.decode(BridgeFailurePayload.self, forKey: "error") : nil
        try result?.validateProtocolBudget()
        guard id.range(of: #"^[A-Za-z0-9._:-]{1,128}$"#, options: .regularExpression) != nil else {
            throw BridgeDecodingError.invalidEnvelope
        }
    }
}

struct BridgeEvent: Codable, Sendable {
    let version: Int
    let event: String
    let spaceSession: String?
    let payload: JSONValue

    init(version: Int, event: String, spaceSession: String?, payload: JSONValue) {
        self.version = version
        self.event = event
        self.spaceSession = spaceSession
        self.payload = payload
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        event = try container.decode(String.self, forKey: "event")
        version = try container.decode(Int.self, forKey: "version")
        payload = try container.decode(JSONValue.self, forKey: "payload")
        try payload.validateProtocolBudget()
        if event == "protocol.fatal" {
            try requireExactKeys(container.allKeys, ["event", "payload", "version"])
            spaceSession = nil
            let object = try strictObject(payload, required: ["code"])
            guard object["code"] == .string("invalid_frame") || object["code"] == .string("output_failed") else {
                throw BridgeDecodingError.invalidEnvelope
            }
        } else if event == "memory.changed" {
            try requireExactKeys(container.allKeys, ["event", "payload", "spaceSession", "version"])
            spaceSession = try container.decode(String.self, forKey: "spaceSession")
            guard spaceSession?.range(of: #"^[A-Za-z0-9_-]{32,256}$"#, options: .regularExpression) != nil else {
                throw BridgeDecodingError.invalidEnvelope
            }
            try BridgeResultValidator.validateMutationPayload(payload)
        } else {
            throw BridgeDecodingError.invalidEnvelope
        }
    }
}

struct DynamicCodingKey: CodingKey, Hashable {
    let stringValue: String
    let intValue: Int? = nil
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}

enum BridgeDecodingError: Error { case invalidEnvelope }

private extension KeyedDecodingContainer where Key == DynamicCodingKey {
    func contains(_ key: String) -> Bool { contains(DynamicCodingKey(stringValue: key)!) }
    func decode<T: Decodable>(_ type: T.Type, forKey key: String) throws -> T {
        try decode(type, forKey: DynamicCodingKey(stringValue: key)!)
    }
}

private func requireExactKeys(_ actual: [DynamicCodingKey], _ expected: Set<String>) throws {
    guard Set(actual.map(\.stringValue)) == expected else { throw BridgeDecodingError.invalidEnvelope }
}

func strictObject(
    _ value: JSONValue,
    required: Set<String>,
    optional: Set<String> = []
) throws -> [String: JSONValue] {
    guard case let .object(object) = value,
          required.isSubset(of: Set(object.keys)),
          Set(object.keys).isSubset(of: required.union(optional))
    else { throw BridgeDecodingError.invalidEnvelope }
    return object
}

struct BridgeLineFramer: Sendable {
    static let maximumLineBytes = 1_048_576
    private(set) var buffer = Data()

    mutating func append(_ byte: UInt8) throws -> Data? {
        if byte == 0x0A {
            guard !buffer.isEmpty else {
                throw CortexBridgeError.malformedMessage
            }
            let line = buffer
            buffer.removeAll(keepingCapacity: true)
            return line
        }
        guard buffer.count < Self.maximumLineBytes else {
            throw CortexBridgeError.malformedMessage
        }
        buffer.append(byte)
        return nil
    }
}

enum BridgeProtocolContract {
    static let version = 1
    static let name = "memory-cortex/native-app"
}

enum BridgeMethod {
    static let hello = "hello"
    static let openSpace = "spaces.open"
    static let closeSpace = "spaces.close"
    static let systemSummary = "system.summary"
    static let recentActivity = "activity.recent"
    static let listMemories = "memory.list"
    static let searchMemories = "memory.search"
    static let memoryDetail = "memory.detail"
    static let correctMemory = "memory.correct"
    static let retractMemory = "memory.retract"
    static let pendingReview = "review.pending"
    static let promoteMemory = "memory.promote"
    static let hygienePropose = "hygiene.propose"
    static let hygienePreview = "hygiene.preview"
    static let hygieneCommit = "hygiene.commit"
}
