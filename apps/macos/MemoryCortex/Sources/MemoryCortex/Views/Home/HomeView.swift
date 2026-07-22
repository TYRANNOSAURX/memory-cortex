import SwiftUI

struct HomeView: View {
    let store: AppStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                PageHeader(
                    title: "Today",
                    subtitle: "What Memory Cortex changed in \(store.activeSpaceName)",
                    status: store.summary?.health.status ?? store.connectionState.rawValue
                )

                if let summary = store.summary {
                    observationCard(summary)
                    metrics(summary)

                    HStack(alignment: .top, spacing: 18) {
                        activityCard
                            .frame(maxWidth: .infinity)
                        needsCard(summary)
                            .frame(width: 310)
                    }
                } else if store.isLoading {
                    ProgressView("Reading saved memory…")
                        .frame(maxWidth: .infinity, minHeight: 260)
                } else {
                    ContentUnavailableView("No system summary", systemImage: "clock.badge.questionmark")
                }
            }
            .padding(24)
            .frame(maxWidth: 1_250, alignment: .leading)
        }
        .navigationTitle("Today")
    }

    private func observationCard(_ summary: BridgeSystemSummaryResult) -> some View {
        HStack(alignment: .top, spacing: 16) {
            Image(systemName: observationIcon)
                .font(.title)
                .foregroundStyle(observationTint)
                .frame(width: 44, height: 44)
                .background(observationTint.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
            VStack(alignment: .leading, spacing: 7) {
                Text(observationTitle)
                    .font(.title3.weight(.semibold))
                Text(observationDescription)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 12) {
                    observationBadge
                    CapsuleLabel(
                        title: store.recentActivityDigest.changesTodayLabel,
                        systemImage: "calendar",
                        tint: .cortexTeal
                    )
                    if summary.observation.liveProcessingAvailable {
                        CapsuleLabel(title: "Processing observed", systemImage: "waveform.path.ecg", tint: .cortexGreen)
                    }
                    if let sessions = summary.observation.activeMcpSessions {
                        CapsuleLabel(
                            title: "\(sessions.formatted()) active \(sessions == 1 ? "session" : "sessions")",
                            systemImage: "point.3.connected.trianglepath.dotted",
                            tint: .cortexTeal
                        )
                    }
                }
                if let latest = store.recentActivityDigest.latestChangeAt {
                    Text("Last saved change \(latest.cortexRelative)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    Text("No saved changes in the recent activity window")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
        }
        .cortexCard()
        .accessibilityElement(children: .combine)
    }

    private var observationTitle: String {
        switch store.liveObservationState {
        case .inactive: "Saved memory activity"
        case .watching: "Watching saved memory"
        case .delayed: "Live view needs attention"
        }
    }

    private var observationDescription: String {
        switch store.liveObservationState {
        case .inactive:
            "Showing the latest saved snapshot. Bring this window to the front to resume automatic updates."
        case .watching:
            "Watching this space for saved changes. New commits from connected tools appear here automatically."
        case let .delayed(lastSuccessfulAt, diagnosticCode):
            if let lastSuccessfulAt {
                "The saved-memory view could not refresh. The last good snapshot from \(lastSuccessfulAt.cortexRelative) remains visible. [\(diagnosticCode)]"
            } else {
                "The saved-memory view could not refresh yet. The current snapshot remains visible. [\(diagnosticCode)]"
            }
        }
    }

    private var observationIcon: String {
        switch store.liveObservationState {
        case .inactive: "clock.arrow.2.circlepath"
        case .watching: "dot.radiowaves.left.and.right"
        case .delayed: "exclamationmark.arrow.triangle.2.circlepath"
        }
    }

    private var observationTint: Color {
        if case .delayed = store.liveObservationState { return .cortexAmber }
        return .cortexTeal
    }

    @ViewBuilder
    private var observationBadge: some View {
        switch store.liveObservationState {
        case .inactive:
            CapsuleLabel(title: "Latest saved snapshot", systemImage: "checkmark.seal.fill", tint: .cortexGreen)
        case .watching:
            CapsuleLabel(title: "Watching saved memory", systemImage: "eye.fill", tint: .cortexGreen)
        case .delayed:
            CapsuleLabel(title: "Live view delayed", systemImage: "exclamationmark.triangle.fill", tint: .cortexAmber)
        }
    }

    private func metrics(_ summary: BridgeSystemSummaryResult) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 14), count: 4), spacing: 14) {
            MetricTile(
                label: "Active memories",
                value: SafeDisplay.count(summary.ledger.counts.currentMemories, partial: summary.ledger.countsPartial),
                detail: summary.ledger.countsPartial ? "More memories may exist" : "Current space",
                systemImage: "brain.head.profile"
            )
            MetricTile(
                label: "Needs decision",
                value: SafeDisplay.count(summary.ledger.counts.pendingReview, partial: summary.ledger.countsPartial),
                detail: "Suggestions awaiting your choice",
                systemImage: "checklist",
                tint: summary.ledger.counts.pendingReview > 0 ? .cortexAmber : .cortexGreen
            )
            MetricTile(
                label: "Saved versions",
                value: SafeDisplay.count(summary.ledger.counts.factVersions, partial: summary.ledger.countsPartial),
                detail: "Previous values stay available",
                systemImage: "clock.arrow.circlepath"
            )
            MetricTile(
                label: "Retracted",
                value: SafeDisplay.count(summary.ledger.counts.retractedMemories, partial: summary.ledger.countsPartial),
                detail: "Kept in history",
                systemImage: "archivebox",
                tint: .cortexTeal
            )
        }
    }

    private var activityCard: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("What changed recently").font(.title3.weight(.semibold))
                Spacer()
                if store.activity?.earlierEventsMayExist == true {
                    Text("Latest saved changes").font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(.bottom, 10)

            if let events = store.activity?.events, !events.isEmpty {
                ForEach(events.prefix(8)) { event in
                    ActivityRow(event: event)
                    if event.id != events.prefix(8).last?.id { Divider() }
                }
            } else {
                Text("No saved memory changes in the recent activity window.")
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 28)
                    .frame(maxWidth: .infinity)
            }
        }
        .cortexCard()
    }

    private func needsCard(_ summary: BridgeSystemSummaryResult) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Needs you").font(.title3.weight(.semibold))
            Divider()
            if summary.ledger.counts.pendingReview > 0 || summary.ledger.countsPartial {
                Button {
                    Task { await store.selectDestination(.review) }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.title2)
                            .foregroundStyle(Color.cortexAmber)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(SafeDisplay.reviewNeed(
                                summary.ledger.counts.pendingReview,
                                partial: summary.ledger.countsPartial
                            ))
                            Text("Check the recommendation and source").font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            } else {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.circle")
                        .font(.title2)
                        .foregroundStyle(Color.cortexGreen)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Nothing needs you")
                        Text("Routine memory work continues automatically").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                }
            }

            Divider()

            LabeledContent("Search", value: summary.indexes.status.capitalized)
            LabeledContent("Memory mode", value: profileLabel(summary.runtime.profile))
            LabeledContent("Repair check", value: summary.runtime.reconciliationRequired ? "Needs attention" : "No action needed")

            if summary.ledger.countsPartial {
                Label("More memories exist than this page could count. Displayed totals are minimums.", systemImage: "info.circle")
                    .font(.caption)
                    .foregroundStyle(Color.cortexAmber)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .cortexCard()
    }

    private func profileLabel(_ profile: String) -> String {
        switch profile {
        case "codex-hybrid": "Local storage + Codex"
        case "exact-only": "Local exact search"
        case "openai-compatible": "Local storage + chosen provider"
        default: profile.replacingOccurrences(of: "-", with: " ").capitalized
        }
    }
}

private struct ActivityRow: View {
    let event: BridgeActivityResult.Event
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false

    private var icon: String {
        switch event.kind {
        case "memory.corrected": "pencil"
        case "memory.promoted": "checkmark.seal"
        case "memory.retracted": "archivebox"
        default: "plus"
        }
    }

    private var title: String {
        switch event.kind {
        case "memory.corrected": "Memory corrected"
        case "memory.promoted": "Candidate promoted"
        case "memory.retracted": "Memory retracted"
        default: "Memory asserted"
        }
    }

    var body: some View {
        HStack(spacing: 13) {
            Image(systemName: icon)
                .foregroundStyle(Color.cortexTeal)
                .frame(width: 30, height: 30)
                .background(Color.cortexTeal.opacity(0.1), in: Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.callout.weight(.medium))
                Text(showTechnicalDetails
                    ? "\(SafeDisplay.text(event.entityId, limit: 80)) · \(SafeDisplay.text(event.attribute, limit: 80))"
                    : SafeDisplay.fieldLabel(event.attribute))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            Text(event.occurredAt.cortexRelative)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 10)
        .accessibilityElement(children: .combine)
    }
}
