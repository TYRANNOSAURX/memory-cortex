import SwiftUI

struct SidebarView: View {
    let store: AppStore

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "square.stack.3d.up.fill")
                    .font(.title2)
                    .foregroundStyle(Color.cortexTeal)
                Text("Memory Cortex")
                    .font(.headline)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 16)

            List {
                Section {
                    ForEach(AppDestination.allCases) { destination in
                        Button {
                            select(destination)
                        } label: {
                            Label(destination.title, systemImage: destination.systemImage)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .badge(SidebarBadge.count(
                            for: destination,
                            summary: store.summary,
                            hygieneScan: store.hygieneScan
                        ))
                        .listRowBackground(
                            store.destination == destination
                                ? Color.accentColor.opacity(0.14)
                                : Color.clear
                        )
                        .accessibilityAddTraits(store.destination == destination ? .isSelected : [])
                        .accessibilityHint("Command \(AppDestination.allCases.firstIndex(of: destination)! + 1)")
                    }
                }
            }
            .listStyle(.sidebar)

            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 7) {
                    StatusDot(status: store.connectionState.rawValue)
                    Text(store.connectionState.label)
                }
                .font(.caption)

                Text(store.activeSpaceName)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
        }
    }

    private func select(_ destination: AppDestination) {
        guard destination != store.destination else { return }
        store.destination = destination
        Task { await store.refreshCurrentDestination() }
    }

}

/// A numeric badge implies an exact count. Hide it when the bridge says the
/// backing scan is partial; the destination itself still shows the bounded
/// result warning and loaded count.
enum SidebarBadge {
    static func count(
        for destination: AppDestination,
        summary: BridgeSystemSummaryResult?,
        hygieneScan: BridgeHygieneScanResult?
    ) -> Int {
        switch destination {
        case .review:
            guard let summary, !summary.ledger.countsPartial else { return 0 }
            return summary.ledger.counts.pendingReview
        case .cleanup:
            guard let hygieneScan, !hygieneScan.scan.partial else { return 0 }
            return hygieneScan.proposals.count
        default: return 0
        }
    }
}
