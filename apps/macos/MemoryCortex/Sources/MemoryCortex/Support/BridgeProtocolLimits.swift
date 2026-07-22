import Foundation

enum BridgeProtocolLimits {
    static let maximumSafeInteger: Int64 = 9_007_199_254_740_991
    static let maximumJSONDepth = 24
    static let maximumJSONNodes = 10_000
    static let maximumJSONKeyUTF16Units = 512
    static let maximumJSONStringUTF16Units = 131_072
    static let maximumFactValueBytes = 131_072
    static let maximumTimestampUTF16Units = 64

    static func isSafeJSONNumber(_ value: Double) -> Bool {
        value.isFinite && (
            value.rounded(.towardZero) != value ||
                abs(value) <= Double(maximumSafeInteger)
        )
    }
}

extension JSONValue {
    /// Applies the language-neutral recursive JSON budget. The root is depth
    /// zero; every container and scalar is one node. Object keys are bounded
    /// strings but are not additional value nodes.
    func validateProtocolBudget() throws {
        var nodes = 0
        try validateProtocolBudget(depth: 0, nodes: &nodes)
    }

    func validateFactValueBudget() throws {
        try validateProtocolBudget()
        let encoded: Data
        do {
            let encoder = JSONEncoder()
            // Match JSON.stringify: a slash is one UTF-8 byte, not `\/`.
            encoder.outputFormatting = .withoutEscapingSlashes
            encoded = try encoder.encode(self)
        } catch {
            throw BridgeDecodingError.invalidEnvelope
        }
        guard encoded.count <= BridgeProtocolLimits.maximumFactValueBytes else {
            throw BridgeDecodingError.invalidEnvelope
        }
    }

    private func validateProtocolBudget(depth: Int, nodes: inout Int) throws {
        guard depth <= BridgeProtocolLimits.maximumJSONDepth else {
            throw BridgeDecodingError.invalidEnvelope
        }
        nodes += 1
        guard nodes <= BridgeProtocolLimits.maximumJSONNodes else {
            throw BridgeDecodingError.invalidEnvelope
        }

        switch self {
        case let .string(value):
            guard value.utf16.count <= BridgeProtocolLimits.maximumJSONStringUTF16Units else {
                throw BridgeDecodingError.invalidEnvelope
            }
        case let .integer(value):
            guard (-BridgeProtocolLimits.maximumSafeInteger...BridgeProtocolLimits.maximumSafeInteger).contains(value) else {
                throw BridgeDecodingError.invalidEnvelope
            }
        case let .number(value):
            guard BridgeProtocolLimits.isSafeJSONNumber(value) else {
                throw BridgeDecodingError.invalidEnvelope
            }
        case let .array(values):
            for value in values {
                try value.validateProtocolBudget(depth: depth + 1, nodes: &nodes)
            }
        case let .object(values):
            for (key, value) in values {
                guard key.utf16.count <= BridgeProtocolLimits.maximumJSONKeyUTF16Units else {
                    throw BridgeDecodingError.invalidEnvelope
                }
                try value.validateProtocolBudget(depth: depth + 1, nodes: &nodes)
            }
        case .bool, .null:
            break
        }
    }
}

enum BridgeTimestamp {
    private static let shape = #"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$"#

    static func isValid(_ value: String) -> Bool {
        guard value.utf16.count <= BridgeProtocolLimits.maximumTimestampUTF16Units,
              value.range(of: shape, options: .regularExpression) != nil
        else { return false }

        let bytes = Array(value.utf8)
        guard bytes.count >= 20,
              let year = decimal(bytes[0..<4]),
              let month = decimal(bytes[5..<7]),
              let day = decimal(bytes[8..<10]),
              let hour = decimal(bytes[11..<13]),
              let minute = decimal(bytes[14..<16]),
              let second = decimal(bytes[17..<19]),
              (1...9_999).contains(year),
              (1...12).contains(month),
              (0...23).contains(hour),
              (0...59).contains(minute),
              (0...59).contains(second),
              (1...daysInMonth(month, year: year)).contains(day)
        else { return false }

        let zoneStart: Int
        if bytes[19] == 0x2E {
            guard let index = bytes[20...].firstIndex(where: {
                $0 == 0x5A || $0 == 0x2B || $0 == 0x2D
            }), (1...9).contains(index - 20)
            else { return false }
            zoneStart = index
        } else {
            zoneStart = 19
        }

        if bytes[zoneStart] == 0x5A {
            return zoneStart == bytes.count - 1
        }
        guard zoneStart + 6 == bytes.count,
              let zoneHour = decimal(bytes[(zoneStart + 1)..<(zoneStart + 3)]),
              let zoneMinute = decimal(bytes[(zoneStart + 4)..<(zoneStart + 6)]),
              (0...59).contains(zoneMinute),
              zoneHour < 18 || (zoneHour == 18 && zoneMinute == 0)
        else { return false }
        return true
    }

    static func decode(_ value: String) -> Date? {
        guard isValid(value) else { return nil }
        return try? Date(value, strategy: .iso8601)
    }

    private static func decimal(_ bytes: ArraySlice<UInt8>) -> Int? {
        Int(String(decoding: bytes, as: UTF8.self))
    }

    private static func daysInMonth(_ month: Int, year: Int) -> Int {
        switch month {
        case 2:
            let leap = year.isMultiple(of: 400) || (year.isMultiple(of: 4) && !year.isMultiple(of: 100))
            return leap ? 29 : 28
        case 4, 6, 9, 11:
            return 30
        default:
            return 31
        }
    }
}

extension String {
    func prefixUTF16Units(_ maximum: Int) -> String {
        guard utf16.count > maximum else { return self }
        let view = utf16
        var end = view.index(view.startIndex, offsetBy: maximum)
        while String.Index(end, within: self) == nil {
            end = view.index(before: end)
        }
        return String(self[..<String.Index(end, within: self)!])
    }
}
