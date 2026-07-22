import SwiftUI

struct MemoryDetailView: View {
    let store: AppStore
    let detail: BridgeMemoryDetailResult
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false
    @State private var correctionContext: MemoryMutationContext?
    @State private var retractionContext: MemoryMutationContext?

    var body: some View {
        HStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    header
                    valueCard
                    provenanceJourney
                    history
                }
                .padding(24)
                .frame(maxWidth: 840, alignment: .leading)
            }

            Divider()
            inspector
                .frame(width: 270)
        }
        .sheet(item: $correctionContext) { context in
            CorrectionSheet(store: store, context: context)
        }
        .sheet(item: $retractionContext) { context in
            RetractionSheet(store: store, context: context)
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(SafeDisplay.fieldLabel(detail.current.attribute))
                    .font(.system(size: 27, weight: .semibold, design: .rounded))
                if detail.isCurrent {
                    CapsuleLabel(title: "Current", systemImage: "checkmark.circle.fill", tint: .cortexGreen)
                } else {
                    CapsuleLabel(title: "Historical", systemImage: "clock", tint: .secondary)
                }
                CapsuleLabel(title: detail.current.authority.displayName, systemImage: "person.badge.shield.checkmark")
            }
            if showTechnicalDetails {
                Text("\(SafeDisplay.text(detail.current.entityId, limit: 100)) · \(SafeDisplay.text(detail.current.path, limit: 140))")
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            if !detail.isCurrent {
                Label("You selected a historical version. Actions below apply only to the current fact.", systemImage: "clock.arrow.circlepath")
                    .font(.callout)
                    .foregroundStyle(Color.cortexAmber)
            }
        }
    }

    private var valueCard: some View {
        VStack(alignment: .leading, spacing: 11) {
            Text("Current value").font(.headline)
            Text(SafeDisplay.text(detail.current.value?.displayValue ?? "Retracted", limit: 16_000))
                .font(.system(.body, design: .rounded))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            if detail.current.valueTruncated {
                Label("Only a preview fits in this view. The full stored value remains unchanged.", systemImage: "info.circle")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .cortexCard()
    }

    private var provenanceJourney: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Why Cortex remembers this").font(.title3.weight(.semibold))
                Spacer()
                if !detail.provenanceComplete {
                    Text("Bounded history").font(.caption).foregroundStyle(Color.cortexAmber)
                }
            }
            ForEach(detail.provenance) { provenance in
                HStack(alignment: .top, spacing: 13) {
                    Image(systemName: provenance.kind == "promotion" ? "checkmark.seal.fill" : "eye.fill")
                        .foregroundStyle(Color.cortexTeal)
                        .frame(width: 30, height: 30)
                        .background(Color.cortexTeal.opacity(0.1), in: Circle())
                    VStack(alignment: .leading, spacing: 3) {
                        Text(provenanceLabel(provenance.kind)).font(.callout.weight(.semibold))
                        Text(SafeDisplay.sourceLabel(provenance.sourceLabel))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        if provenance.hasExternalReference {
                            Text("A private source link is retained, while this app shows only its safe label.")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                    }
                    Spacer()
                    Text(provenance.observedAt.cortexTimestamp)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private var history: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Version history").font(.title3.weight(.semibold))
                Spacer()
                Text(detail.historyComplete ? "All available" : "Recent versions")
                    .font(.caption)
                    .foregroundStyle(detail.historyComplete ? Color.secondary : Color.cortexAmber)
            }
            ForEach(detail.history) { revision in
                HStack(alignment: .top, spacing: 12) {
                    Group {
                        if showTechnicalDetails {
                            Text("#\(revision.revision)")
                                .font(.caption.monospacedDigit())
                        } else {
                            Image(systemName: revision.status == "current" ? "checkmark.circle.fill" : "clock.arrow.circlepath")
                                .accessibilityLabel(revision.status == "current" ? "Current version" : "Earlier version")
                        }
                    }
                    .foregroundStyle(revision.status == "current" ? Color.cortexGreen : Color.secondary)
                    .frame(width: 62, alignment: .leading)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(SafeDisplay.text(revision.valuePreview, limit: 500)).lineLimit(3)
                        Text("\(versionLabel(revision.status)) · \(revision.assertedAt.cortexTimestamp)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 7)
                Divider()
            }
        }
    }

    private var inspector: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("Actions").font(.headline)
                Button {
                    correctionContext = MemoryMutationContext(detail: detail)
                } label: {
                    Label("Correct memory", systemImage: "pencil")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(detail.current.value?.type != .string || detail.headRevision == nil)

                Button {
                    retractionContext = MemoryMutationContext(detail: detail)
                } label: {
                    Label("Stop agents using this memory…", systemImage: "archivebox")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(detail.headRevision == nil)

                Text("Corrections keep the previous value in history. Stopping use does not erase the record.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                if showTechnicalDetails {
                    Divider()
                    Text("Technical details").font(.headline)
                    LabeledContent("Entity key", value: SafeDisplay.text(detail.current.entityId, limit: 80))
                    LabeledContent("Attribute key", value: SafeDisplay.text(detail.current.attribute, limit: 80))
                    LabeledContent("Added by", value: detail.current.authority.displayName)
                    LabeledContent("Extraction confidence", value: detail.current.confidence.formatted(.percent.precision(.fractionLength(0))))
                    LabeledContent("Saved", value: detail.current.assertedAt.cortexTimestamp)
                    LabeledContent("Revision", value: "#\(detail.current.revision)")
                }
            }
            .padding(18)
        }
        .background(.ultraThinMaterial)
    }

    private func provenanceLabel(_ kind: String) -> String {
        switch kind {
        case "promotion": "Approved for active use"
        case "session": "Found in a session"
        case "connector": "Found by a connected source"
        case "interactive": "Added by you"
        default: "Source recorded"
        }
    }

    private func versionLabel(_ status: String) -> String {
        switch status {
        case "current": "Current"
        case "retracted": "No longer active"
        default: "Earlier version"
        }
    }
}
