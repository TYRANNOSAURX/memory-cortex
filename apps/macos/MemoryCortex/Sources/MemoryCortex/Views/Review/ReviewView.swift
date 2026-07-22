import SwiftUI

struct ReviewView: View {
    let store: AppStore
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false
    @State private var promotionContext: PromotionContext?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                PageHeader(
                    title: "Decisions",
                    subtitle: "Only decisions Memory Cortex cannot make safely on its own"
                )

                Label(
                    "Routine capture and retrieval happen automatically. A suggestion pauses here only when your approval would change what agents can use. Its source and previous history stay attached.",
                    systemImage: "checkmark.seal"
                )
                .font(.callout)
                .foregroundStyle(.secondary)
                .cortexCard()

                if let pending = store.pendingReview {
                    if pending.candidates.isEmpty {
                        ContentUnavailableView(
                            "No decisions waiting",
                            systemImage: "checkmark.circle",
                            description: Text("No suggestions currently need your approval.")
                        )
                        .frame(minHeight: 320)
                    } else {
                        LazyVStack(spacing: 12) {
                            ForEach(pending.candidates) { candidate in
                                ReviewCandidateCard(
                                    candidate: candidate,
                                    canPromote: pending.headRevision != nil,
                                    showTechnicalDetails: showTechnicalDetails
                                ) {
                                    promotionContext = PromotionContext(
                                        candidate: candidate,
                                        headRevision: pending.headRevision
                                    )
                                }
                            }
                        }

                        if pending.nextCursor != nil {
                            Button("Load more candidates") { Task { await store.loadMorePendingReview() } }
                                .disabled(store.isLoading)
                                .frame(maxWidth: .infinity)
                        }
                    }
                } else {
                    ProgressView("Loading decisions…")
                        .frame(maxWidth: .infinity, minHeight: 320)
                }
            }
            .padding(24)
            .frame(maxWidth: 1_020, alignment: .leading)
        }
        .navigationTitle("Decisions")
        .confirmationDialog(
            "Add this to active memory?",
            isPresented: Binding(
                get: { promotionContext != nil },
                set: { if !$0 { promotionContext = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("Approve memory") {
                guard let context = promotionContext else { return }
                promotionContext = nil
                Task { _ = await store.promote(context) }
            }
            Button("Cancel", role: .cancel) { promotionContext = nil }
        } message: {
            Text("Agents will be able to use this memory. The source stays attached, and if anything changed since you opened this page, Memory Cortex will stop and refresh instead of applying an outdated decision.")
        }
    }
}

private struct ReviewCandidateCard: View {
    let candidate: BridgeFactSummary
    let canPromote: Bool
    let showTechnicalDetails: Bool
    let promote: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 16) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.title2)
                .foregroundStyle(Color.cortexAmber)
                .frame(width: 42, height: 42)
                .background(Color.cortexAmber.opacity(0.1), in: RoundedRectangle(cornerRadius: 11))
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(SafeDisplay.fieldLabel(candidate.attribute))
                        .font(.headline)
                    Spacer()
                    CapsuleLabel(
                        title: "Needs approval",
                        systemImage: "person.badge.clock",
                        tint: .cortexAmber
                    )
                }
                Text(SafeDisplay.text(candidate.valuePreview, limit: 1_000))
                    .font(.body)
                    .textSelection(.enabled)

                VStack(alignment: .leading, spacing: 6) {
                    decisionLine(
                        "Recommendation",
                        "Approve only if this is still true and useful in future sessions."
                    )
                    decisionLine(
                        "Why this needs you",
                        "\(sourceDescription(candidate.provenanceKind)). Cortex keeps it out of active memory until you decide."
                    )
                    decisionLine(
                        "What approval changes",
                        "Agents can use this memory. Its source and earlier versions stay attached."
                    )
                    decisionLine(
                        "Can I undo it?",
                        "Yes. You can stop agents using the approved memory later; its source and history remain."
                    )
                    decisionLine(
                        "Safest choice",
                        "If you are unsure, leave it unapproved. Nothing changes."
                    )
                }
                .font(.caption)
                .padding(10)
                .background(Color.secondary.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))

                HStack(spacing: 16) {
                    Label(sourceDescription(candidate.provenanceKind), systemImage: "link")
                    Label(candidate.assertedAt.cortexTimestamp, systemImage: "clock")
                    if showTechnicalDetails {
                        Label(SafeDisplay.text(candidate.entityId, limit: 100), systemImage: "number")
                        Label(
                            "Extraction confidence \(candidate.confidence.formatted(.percent.precision(.fractionLength(0))))",
                            systemImage: "gauge.with.dots.needle.50percent"
                        )
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            Button("Approve…", action: promote)
                .buttonStyle(.borderedProminent)
                .disabled(!canPromote)
                .accessibilityHint("Opens a confirmation before agents can use this memory")
        }
        .cortexCard()
        .accessibilityElement(children: .contain)
    }

    private func sourceDescription(_ kind: String) -> String {
        switch kind {
        case "session": "Found in a session"
        case "connector": "Found by a source"
        case "promotion": "Previously approved"
        case "interactive": "Added by a person"
        default: "Source recorded"
        }
    }

    private func decisionLine(_ title: String, _ detail: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text("\(title):").fontWeight(.semibold)
            Text(detail).foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
