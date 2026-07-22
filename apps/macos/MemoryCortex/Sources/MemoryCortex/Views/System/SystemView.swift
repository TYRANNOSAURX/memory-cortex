import SwiftUI

struct SystemView: View {
    let store: AppStore
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                PageHeader(
                    title: "System",
                    subtitle: "Health, search, and saved history for \(store.activeSpaceName)",
                    status: store.summary?.health.status
                )

                if let summary = store.summary {
                    if summary.ledger.countsPartial {
                        PartialResultsBanner(text: "More memories exist than this summary could count. Displayed totals are minimums.")
                    }
                    healthGrid(summary)
                    chainCard(summary)
                    runtimeCard(summary)
                } else {
                    ProgressView("Reading system summary…")
                        .frame(maxWidth: .infinity, minHeight: 320)
                }
            }
            .padding(24)
            .frame(maxWidth: 1_080, alignment: .leading)
        }
        .navigationTitle("System")
    }

    private func healthGrid(_ summary: BridgeSystemSummaryResult) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Service health").font(.title3.weight(.semibold))
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 210), spacing: 12)], spacing: 12) {
                ForEach(summary.health.components) { component in
                    HStack(spacing: 11) {
                        StatusDot(status: component.status)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(componentLabel(component.name)).font(.callout.weight(.semibold))
                            if showTechnicalDetails {
                                Text(component.code.replacingOccurrences(of: "_", with: " ").capitalized)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Text(component.status.capitalized).font(.caption)
                    }
                    .padding(13)
                    .background(.background.opacity(0.7), in: RoundedRectangle(cornerRadius: 10))
                    .overlay { RoundedRectangle(cornerRadius: 10).stroke(.separator.opacity(0.5)) }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .cortexCard()
    }

    private func chainCard(_ summary: BridgeSystemSummaryResult) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Label("Saved history", systemImage: "link.circle.fill")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(Color.cortexTeal)
                Spacer()
                Text("Updated \(summary.updatedAt.cortexRelative)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Divider()
            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible()), GridItem(.flexible())], spacing: 16) {
                SystemDatum(label: "Current memories", value: SafeDisplay.count(summary.ledger.counts.currentMemories, partial: summary.ledger.countsPartial))
                SystemDatum(label: "Saved versions", value: SafeDisplay.count(summary.ledger.counts.factVersions, partial: summary.ledger.countsPartial))
                SystemDatum(label: "Retracted", value: SafeDisplay.count(summary.ledger.counts.retractedMemories, partial: summary.ledger.countsPartial))
                if showTechnicalDetails {
                    SystemDatum(label: "Latest sequence", value: summary.ledger.head.sequence.formatted())
                    SystemDatum(label: "Integrity hash", value: SafeDisplay.shortHash(summary.ledger.head.hash))
                    SystemDatum(label: "Revision ID", value: SafeDisplay.shortHash(summary.ledger.head.revision))
                }
            }
        }
        .cortexCard()
    }

    private func runtimeCard(_ summary: BridgeSystemSummaryResult) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("How Cortex is running").font(.headline)
            LabeledContent("Memory mode", value: profileLabel(summary.runtime.profile))
            LabeledContent("Search", value: summary.indexes.status == "healthy" ? "Ready" : summary.indexes.status.capitalized)
            LabeledContent("Repair check", value: summary.runtime.reconciliationRequired ? "Needs your attention" : "No action needed")

            if showTechnicalDetails {
                Divider()
                LabeledContent("Semantic search", value: summary.runtime.semantic ? "Configured" : "Disabled")
                LabeledContent("Exact index", value: summary.indexes.lexical.status.capitalized)
                LabeledContent("Similarity index", value: summary.indexes.vector == nil ? "Not configured" : "Configured")
                LabeledContent("New-memory visibility", value: summary.indexes.vector?.visibility.capitalized ?? "Immediate")
                LabeledContent("Bridge", value: store.hello?.bridgeVersion ?? "Unknown")
                LabeledContent("Saved-change watcher", value: watcherLabel)
                LabeledContent(
                    "Processing telemetry",
                    value: summary.observation.liveProcessingAvailable ? "Reported by engine" : "Not reported by engine"
                )
                LabeledContent(
                    "Active MCP sessions",
                    value: summary.observation.activeMcpSessions?.formatted() ?? "Not reported by engine"
                )
            }
        }
        .cortexCard()
    }

    private var watcherLabel: String {
        switch store.liveObservationState {
        case .inactive: "Paused with main window inactive"
        case .watching: "Watching saved commits"
        case let .delayed(_, code): "Delayed [\(code)]"
        }
    }

    private func profileLabel(_ profile: String) -> String {
        switch profile {
        case "codex-hybrid": "Local storage + Codex"
        case "exact-only": "Local exact search"
        case "openai-compatible": "Local storage + chosen provider"
        default: profile.replacingOccurrences(of: "-", with: " ").capitalized
        }
    }

    private func componentLabel(_ component: String) -> String {
        switch component {
        case "sqlite": "Memory database"
        case "ledger": "Saved memory"
        case "lexical": "Exact search"
        case "vector": "Similarity search"
        case "objects": "Attachments"
        case "embedder": "Meaning search"
        case "runtime": "Memory engine"
        default: component.replacingOccurrences(of: "-", with: " ").capitalized
        }
    }
}

private struct SystemDatum: View {
    let label: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.body.monospacedDigit()).textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
