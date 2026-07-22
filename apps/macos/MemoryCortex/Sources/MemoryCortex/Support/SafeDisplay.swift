import Foundation

enum SafeDisplay {
    static func text(_ value: String, limit: Int = 8_000) -> String {
        let single = value.replacingOccurrences(of: "\0", with: "")
        guard single.count > limit else { return single }
        return String(single.prefix(limit)) + "…"
    }

    static func sourceLabel(_ value: String) -> String {
        let bounded = text(value, limit: 120)
        if bounded.hasPrefix("/") || bounded.hasPrefix("file:") { return "Local source" }
        if var components = URLComponents(string: bounded), components.scheme != nil {
            components.user = nil
            components.password = nil
            components.query = nil
            components.fragment = nil
            return text(components.string ?? "External source", limit: 120)
        }
        return bounded
    }

    static func shortHash(_ value: String?) -> String {
        guard let value, !value.isEmpty else { return "Not available" }
        return value.count <= 12 ? value : String(value.prefix(12)) + "…"
    }

    static func count(_ value: Int, partial: Bool) -> String {
        (partial ? "At least " : "") + value.formatted()
    }

    static func reviewNeed(_ value: Int, partial: Bool) -> String {
        let subject = value == 1 ? "memory needs" : "memories need"
        return "\(count(value, partial: partial)) \(subject) a decision"
    }

    static func decisionCount(_ value: Int, partial: Bool) -> String {
        "\(count(value, partial: partial)) \(value == 1 ? "decision" : "decisions")"
    }

    static func fieldLabel(_ value: String) -> String {
        let bounded = text(value, limit: 120)
        let spaced = bounded
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: ".", with: " ")
        let collapsed = spaced
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
        guard !collapsed.isEmpty else { return "Memory" }
        return collapsed.prefix(1).uppercased() + collapsed.dropFirst()
    }
}

extension Date {
    var cortexRelative: String { formatted(.relative(presentation: .named)) }
    var cortexTimestamp: String { formatted(date: .abbreviated, time: .shortened) }
}
