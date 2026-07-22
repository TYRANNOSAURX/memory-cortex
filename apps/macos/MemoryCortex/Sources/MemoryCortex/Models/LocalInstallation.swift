import Foundation

struct LocalInstallation: Identifiable, Equatable, Sendable {
    enum Profile: String, Equatable, Sendable {
        case codexHybrid = "codex-hybrid"
        case exactOnly = "exact-only"
        case ollamaLocal = "ollama-local"
        case openAICompatible = "openai-compatible"

        var title: String {
            switch self {
            case .codexHybrid: "Local storage + Codex"
            case .exactOnly: "Local exact search"
            case .ollamaLocal: "Fully local"
            case .openAICompatible: "Local storage + chosen provider"
            }
        }
    }

    let id: String
    let profile: Profile
    let spaceNames: [String]

    var title: String {
        guard let first = spaceNames.first else { return "Memory installation" }
        if spaceNames.count == 1 { return Self.safeLabel(first, limit: 64) }
        return "\(Self.safeLabel(first, limit: 48)) + \(spaceNames.count - 1) more"
    }

    var menuTitle: String { Self.safeLabel(title, limit: 30) }

    var detail: String {
        let spaces = spaceNames.count == 1 ? "1 memory space" : "\(spaceNames.count) memory spaces"
        return "\(profile.title) · \(spaces)"
    }

    static func isValidID(_ value: String) -> Bool {
        value.range(
            of: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"#,
            options: .regularExpression
        ) != nil
    }

    private static func safeLabel(_ value: String, limit: Int) -> String {
        let collapsed = value
            .replacingOccurrences(of: "\0", with: "")
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
        let fallback = collapsed.isEmpty ? "Memory installation" : collapsed
        guard fallback.count > limit else { return fallback }
        return String(fallback.prefix(max(1, limit - 1))) + "…"
    }
}
