import Foundation

enum AppDestination: String, CaseIterable, Codable, Identifiable, Sendable {
    case home
    case memories
    case review
    case cleanup
    case sources
    case system
    case privacy

    /// Destinations that belong in the app's everyday navigation.
    ///
    /// Sources is currently informational, while system and privacy controls
    /// already live in Settings. Keep those routes available to existing code
    /// without presenting duplicate, non-actionable sidebar or shortcut items.
    static let allCases: [AppDestination] = [
        .home,
        .memories,
        .review,
        .cleanup,
    ]

    /// Every routed destination, including secondary screens that are not part
    /// of the primary sidebar or Command-1…Command-4 navigation.
    static let routedCases: [AppDestination] = allCases + [
        .sources,
        .system,
        .privacy,
    ]

    var id: String { rawValue }

    var title: String {
        switch self {
        case .home: "Home"
        case .memories: "Memories"
        case .review: "Decisions"
        case .cleanup: "Clean Up"
        case .sources: "Sources"
        case .system: "System"
        case .privacy: "Privacy"
        }
    }

    var systemImage: String {
        switch self {
        case .home: "sparkles"
        case .memories: "brain.head.profile"
        case .review: "checklist"
        case .cleanup: "wand.and.stars.inverse"
        case .sources: "square.stack.3d.up"
        case .system: "waveform.path.ecg"
        case .privacy: "lock.shield"
        }
    }
}
