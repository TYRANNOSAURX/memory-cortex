import SwiftUI

struct SourcesView: View {
    let store: AppStore
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                PageHeader(
                    title: "Sources",
                    subtitle: "See where memories came from and how sources are managed"
                )

                HStack(alignment: .top, spacing: 16) {
                    Image(systemName: "square.stack.3d.up.slash")
                        .font(.title)
                        .foregroundStyle(Color.cortexTeal)
                        .frame(width: 48, height: 48)
                        .background(Color.cortexTeal.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                    VStack(alignment: .leading, spacing: 7) {
                        Text("Source connections are read-only in this version")
                            .font(.title3.weight(.semibold))
                        Text("You can inspect where each memory came from. Adding, scheduling, pausing, and syncing sources are not available in this build yet.")
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer()
                }
                .cortexCard()

                LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 16) {
                    BoundaryCard(
                        title: "What is available",
                        systemImage: "checkmark.seal",
                        tint: .cortexGreen,
                        items: [
                            "Where each memory came from",
                            "Readable source names",
                            "When the information was observed",
                            "Whether source history is still attached",
                        ]
                    )
                    if showTechnicalDetails {
                        BoundaryCard(
                            title: "Advanced tools today",
                            systemImage: "terminal",
                            tint: .cortexTeal,
                            items: [
                                "Connector authentication",
                                "Schedules and polling checkpoints",
                                "Pause, resume, and retirement",
                                "Delete/rewrite circuit-breaker approvals",
                            ]
                        )
                    }
                }

                VStack(alignment: .leading, spacing: 12) {
                    Text("How source safety works").font(.title3.weight(.semibold))
                    SourceTrustRow(icon: "1.circle.fill", title: "Screen incoming content", detail: "Memory Cortex checks source content for sensitive data before saving it.")
                    SourceTrustRow(icon: "2.circle.fill", title: "Require approval", detail: "Suggestions from sessions and connected sources cannot become active memory without approval.")
                    SourceTrustRow(icon: "3.circle.fill", title: "Keep the history", detail: "Approvals and corrections create new versions, so the source trail remains available.")
                }
                .cortexCard()
            }
            .padding(24)
            .frame(maxWidth: 1_040, alignment: .leading)
        }
        .navigationTitle("Sources")
    }
}

private struct BoundaryCard: View {
    let title: String
    let systemImage: String
    let tint: Color
    let items: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(title, systemImage: systemImage)
                .font(.headline)
                .foregroundStyle(tint)
            ForEach(items, id: \.self) { item in
                Label(item, systemImage: "circle.fill")
                    .font(.callout)
                    .symbolRenderingMode(.monochrome)
                    .foregroundStyle(.primary, .tertiary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .cortexCard()
    }
}

private struct SourceTrustRow: View {
    let icon: String
    let title: String
    let detail: String

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon).foregroundStyle(Color.cortexTeal)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.callout.weight(.semibold))
                Text(detail).font(.callout).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
