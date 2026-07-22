import AppKit
import SwiftUI

extension Color {
    static let cortexTeal = Color(nsColor: NSColor(
        name: nil,
        dynamicProvider: { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor(red: 0.27, green: 0.82, blue: 0.84, alpha: 1)
                : NSColor(red: 0.00, green: 0.42, blue: 0.47, alpha: 1)
        }
    ))
    static let cortexGreen = Color(nsColor: .systemGreen)
    static let cortexAmber = Color(nsColor: .systemOrange)
    static let cortexRed = Color(nsColor: .systemRed)
}

struct CortexCardModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(18)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(.separator.opacity(0.55), lineWidth: 1)
            }
    }
}

extension View {
    func cortexCard() -> some View { modifier(CortexCardModifier()) }
}

struct StatusDot: View {
    let status: String

    private var color: Color {
        switch status {
        case "healthy", "ready", "connected": .cortexGreen
        case "degraded", "connecting": .cortexAmber
        case "unavailable", "offline", "failed": .cortexRed
        default: .secondary
        }
    }

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .accessibilityHidden(true)
    }
}

struct CapsuleLabel: View {
    let title: String
    let systemImage: String
    var tint: Color = .cortexTeal

    var body: some View {
        Label(title, systemImage: systemImage)
            .font(.caption.weight(.medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(tint.opacity(0.11), in: Capsule())
    }
}
