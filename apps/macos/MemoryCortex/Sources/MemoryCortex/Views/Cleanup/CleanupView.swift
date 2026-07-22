import SwiftUI

private struct PendingCleanupCommit: Equatable {
    let context: HygieneCommitContext
    let keepLabel: String
    let stopLabel: String
}

struct CleanupView: View {
    let store: AppStore
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false
    @State private var pendingCommit: PendingCleanupCommit?

    var body: some View {
        HSplitView {
            proposalList
                .frame(minWidth: 280, idealWidth: 320, maxWidth: 370)
            detail
                .frame(minWidth: 620, maxWidth: .infinity, maxHeight: .infinity)
        }
        .navigationTitle("Clean Up")
        .onChange(of: currentPreviewContexts) { _, _ in pendingCommit = nil }
        .confirmationDialog(
            "Stop using this duplicate?",
            isPresented: Binding(
                get: { pendingCommit != nil },
                set: { if !$0 { pendingCommit = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button(confirmActionTitle, role: .destructive) {
                guard let pendingCommit else { return }
                self.pendingCommit = nil
                Task { _ = await store.commitSupportedHygienePreview(context: pendingCommit.context) }
            }
            Button("Keep both memories", role: .cancel) { pendingCommit = nil }
        } message: {
            Text(confirmActionMessage)
        }
    }

    private var proposalList: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 5) {
                Text("Duplicate review")
                    .font(.title2.weight(.semibold))
                Text("Exact matches within the same entity and field name")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .padding(16)
            Divider()

            switch store.cleanupScanState {
            case .idle:
                sidebarState(
                    title: "Connect to check memories",
                    detail: "Cleanup runs only against the selected local space.",
                    systemImage: "bolt.horizontal.circle",
                    actionTitle: "Reconnect"
                ) { await store.reconnect() }
            case .scanning:
                VStack(spacing: 12) {
                    ProgressView()
                    Text("Checking current memories…")
                        .font(.callout.weight(.medium))
                    Text("Up to 500 memories are checked in this scan.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding()
            case .failed:
                sidebarState(
                    title: "Cleanup scan failed",
                    detail: "No cleanup decisions are available until a fresh scan succeeds.",
                    systemImage: "exclamationmark.arrow.triangle.2.circlepath",
                    actionTitle: "Try again"
                ) { await store.refreshCurrentDestination() }
            case .ready:
                readyProposalList
            }
        }
        .background(.ultraThinMaterial)
    }

    @ViewBuilder
    private var readyProposalList: some View {
        if let scan = store.hygieneScan {
            VStack(alignment: .leading, spacing: 8) {
                Label(memoryCount(scan.scan.examined, verb: "checked"), systemImage: "checkmark.circle")
                if scan.scan.partial {
                    Label("This is a partial scan", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(Color.cortexAmber)
                }
            }
            .font(.caption)
            .padding(12)

            if scan.proposals.isEmpty {
                VStack(spacing: 12) {
                    ContentUnavailableView(
                        "No duplicate choices",
                        systemImage: "checkmark.seal",
                        description: Text(emptyScanDescription)
                    )
                    if store.hiddenCleanupSuggestionCount > 0 {
                        Button("Show hidden suggestions") {
                            Task { await store.restoreHiddenCleanupSuggestions() }
                        }
                        .buttonStyle(.bordered)
                    }
                    Button("Scan again") {
                        Task { await store.refreshCurrentDestination() }
                    }
                    .buttonStyle(.link)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding()
            } else {
                List(scan.proposals, selection: proposalSelection(scan)) { proposal in
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Possible duplicate")
                            .font(.callout.weight(.semibold))
                        Text(memoryCount(proposal.affectedFactIds.count, verb: "to compare"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 6)
                    .tag(proposal.proposalId)
                }
                .listStyle(.inset)

                if store.hiddenCleanupSuggestionCount > 0 {
                    Divider()
                    Button("Show \(store.hiddenCleanupSuggestionCount) hidden") {
                        Task { await store.restoreHiddenCleanupSuggestions() }
                    }
                    .buttonStyle(.link)
                    .font(.caption)
                    .padding(12)
                }
            }
        }
    }

    private func proposalSelection(_ scan: BridgeHygieneScanResult) -> Binding<String?> {
        Binding(
            get: { store.selectedProposalID },
            set: { id in
                guard let proposal = scan.proposals.first(where: { $0.proposalId == id }) else { return }
                store.selectProposal(proposal)
                pendingCommit = nil
                Task { await store.previewHygiene(proposal) }
            }
        )
    }

    private func sidebarState(
        title: String,
        detail: String,
        systemImage: String,
        actionTitle: String,
        action: @escaping @MainActor () async -> Void
    ) -> some View {
        VStack(spacing: 12) {
            ContentUnavailableView(title, systemImage: systemImage, description: Text(detail))
            Button(actionTitle) { Task { await action() } }
                .buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding()
    }

    private var detail: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                PageHeader(
                    title: "Choose what stays current",
                    subtitle: "Compare the pair, preview one append-only retraction, then confirm"
                )

                switch store.cleanupScanState {
                case .idle:
                    detailUnavailable(
                        title: "Cleanup is not connected",
                        detail: "Reconnect before reviewing duplicate candidates.",
                        systemImage: "bolt.horizontal.circle"
                    )
                case .scanning:
                    ProgressView("Checking for tightly scoped exact matches…")
                        .frame(maxWidth: .infinity, minHeight: 360)
                case .failed:
                    detailUnavailable(
                        title: "No trustworthy scan is available",
                        detail: "Try again. Memory Cortex will not show or apply a stale cleanup choice.",
                        systemImage: "exclamationmark.triangle"
                    )
                case .ready:
                    readyDetail
                }
            }
            .padding(24)
            .frame(maxWidth: 1_060, alignment: .leading)
        }
    }

    @ViewBuilder
    private var readyDetail: some View {
        if store.hygieneScan?.scan.partial == true {
            PartialResultsBanner(text: "This scan reached its 500-memory limit. The choices shown are exact matches, but more memories may remain unchecked.")
        }

        if store.cleanupPreviewIsLoading {
            ProgressView("Loading both memories…")
                .frame(maxWidth: .infinity, minHeight: 360)
        } else if store.cleanupPreviewFailed {
            VStack(spacing: 12) {
                detailUnavailable(
                    title: "Comparison could not be loaded",
                    detail: "No action is available until the current pair can be previewed.",
                    systemImage: "arrow.clockwise.circle"
                )
                if let proposal = store.selectedProposal {
                    Button("Try loading this pair again") {
                        Task { await store.previewHygiene(proposal) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
        } else if let preview = store.hygienePreview {
            duplicateWorkflow(preview)
        } else if store.hygieneScan?.proposals.isEmpty == true {
            detailUnavailable(
                title: "Nothing needs a decision",
                detail: emptyScanDescription,
                systemImage: "checkmark.seal"
            )
        } else {
            detailUnavailable(
                title: "Select a possible duplicate",
                detail: "Choose a pair to compare both saved memories.",
                systemImage: "rectangle.2.swap"
            )
        }
    }

    @ViewBuilder
    private func duplicateWorkflow(_ preview: BridgeHygienePreviewResult) -> some View {
        if preview.stale {
            PartialResultsBanner(text: "These memories changed after this comparison was created. Scan again before deciding.")
            Button("Refresh cleanup scan") {
                Task { await store.refreshCurrentDestination() }
            }
            .buttonStyle(.borderedProminent)
        } else if !isScopedExactPair(preview) {
            Label(
                "This pair did not pass the same-entity, same-field-name safety check. No cleanup action is available.",
                systemImage: "lock.shield"
            )
            .foregroundStyle(Color.cortexAmber)
            .cortexCard()
        } else {
            scopeExplanation(preview)
            Text("Current saved memories")
                .font(.title3.weight(.semibold))
            comparison(preview)
            decisionActions(preview)
            nonMutationChoices(preview)
            howSuggestionsAreFound
        }
    }

    private func scopeExplanation(_ preview: BridgeHygienePreviewResult) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Why this pair appeared", systemImage: "equal.circle")
                .font(.headline)
                .foregroundStyle(Color.cortexTeal)
            Text("Both memories have the same exact value for the same entity and field name, but they live at different paths.")
            LabeledContent("Entity", value: SafeDisplay.text(preview.before[0].entityId, limit: 80))
            LabeledContent("Field", value: SafeDisplay.fieldLabel(preview.before[0].attribute))
            Text("Memory Cortex will not merge them. You may keep both, or stop using one while its source and audit history remain available.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .cortexCard()
    }

    private func comparison(_ preview: BridgeHygienePreviewResult) -> some View {
        HStack(alignment: .top, spacing: 14) {
            ForEach(Array(preview.before.enumerated()), id: \.element.factId) { index, fact in
                VStack(alignment: .leading, spacing: 11) {
                    CapsuleLabel(title: memoryLabel(index), systemImage: "doc.text")
                    Text(SafeDisplay.text(fact.valuePreview, limit: 2_000))
                        .font(.title3.weight(.medium))
                        .textSelection(.enabled)
                    Divider()
                    LabeledContent("Path", value: SafeDisplay.text(fact.path, limit: 100))
                    LabeledContent("Source", value: fact.authority.displayName)
                    LabeledContent("Observed", value: fact.assertedAt.cortexTimestamp)
                    if showTechnicalDetails {
                        Divider()
                        LabeledContent("Fact key", value: SafeDisplay.text(fact.factId, limit: 80))
                        LabeledContent("Revision", value: "#\(fact.revision)")
                    }
                }
                .cortexCard()
                .frame(maxWidth: .infinity)
            }
        }
    }

    @ViewBuilder
    private func decisionActions(_ preview: BridgeHygienePreviewResult) -> some View {
        let first = preview.before[0]
        let second = preview.before[1]
        VStack(alignment: .leading, spacing: 12) {
            Text("Choose the current memory")
                .font(.title3.weight(.semibold))
            Text("Your first click creates a retraction preview only. A separate confirmation is required before the ledger changes.")
                .font(.callout)
                .foregroundStyle(.secondary)

            HStack {
                Button("Keep A · stop using B…") {
                    Task { _ = await store.prepareDuplicateRetraction(keepFactID: first.factId, stopUsingFactID: second.factId) }
                }
                .buttonStyle(.borderedProminent)
                Button("Keep B · stop using A…") {
                    Task { _ = await store.prepareDuplicateRetraction(keepFactID: second.factId, stopUsingFactID: first.factId) }
                }
                .buttonStyle(.bordered)
            }
            .disabled(store.cleanupDecisionIsLoading)

            if store.cleanupDecisionIsLoading {
                ProgressView("Building a current retraction preview…")
            } else if store.cleanupDecisionFailed {
                Label("The retraction preview failed. Neither memory changed; choose again to retry.", systemImage: "exclamationmark.triangle")
                    .foregroundStyle(Color.cortexAmber)
            }

            if let decision = store.hygieneDecisionPreview,
               let stopped = decision.before.first,
               let stoppedIndex = preview.before.firstIndex(where: { $0.factId == stopped.factId }) {
                let keptIndex = stoppedIndex == 0 ? 1 : 0
                Divider()
                Label("Retraction preview ready", systemImage: "checkmark.shield")
                    .font(.headline)
                    .foregroundStyle(Color.cortexGreen)
                Text("Memory \(memoryLabel(keptIndex)) remains current. Memory \(memoryLabel(stoppedIndex)) stops being active memory. Its earlier versions and provenance remain in append-only history.")
                Button("Review and stop using \(memoryLabel(stoppedIndex))…") {
                    pendingCommit = PendingCleanupCommit(
                        context: HygieneCommitContext(preview: decision),
                        keepLabel: memoryLabel(keptIndex),
                        stopLabel: memoryLabel(stoppedIndex)
                    )
                }
                .buttonStyle(.borderedProminent)
                .disabled(decision.stale)
            }
        }
        .cortexCard()
    }

    private func nonMutationChoices(_ preview: BridgeHygienePreviewResult) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Keep both memories")
                .font(.headline)
            Text("These choices change only this app's cleanup suggestions. They do not change the memory ledger.")
                .font(.callout)
                .foregroundStyle(.secondary)
            HStack {
                Button("These are different") {
                    guard let proposal = store.selectedProposal else { return }
                    Task { await store.deferCleanupSuggestion(proposal, as: .differentMemories) }
                }
                .buttonStyle(.bordered)
                Button("Remind me in 30 days") {
                    guard let proposal = store.selectedProposal else { return }
                    Task { await store.deferCleanupSuggestion(proposal, as: .thirtyDays) }
                }
                .buttonStyle(.bordered)
            }
        }
        .cortexCard()
    }

    private var howSuggestionsAreFound: some View {
        DisclosureGroup("What Cleanup checks") {
            VStack(alignment: .leading, spacing: 7) {
                Label("Exact values within the same entity and field name", systemImage: "checkmark.circle.fill")
                    .foregroundStyle(Color.cortexGreen)
                Label("Similar wording is not compared", systemImage: "minus.circle")
                Label("Age alone never removes a memory", systemImage: "minus.circle")
                Label("Conflicts need a domain-specific data rule", systemImage: "minus.circle")
            }
            .font(.callout)
            .padding(.top, 8)
        }
        .cortexCard()
    }

    private func detailUnavailable(title: String, detail: String, systemImage: String) -> some View {
        ContentUnavailableView(title, systemImage: systemImage, description: Text(detail))
            .frame(maxWidth: .infinity, minHeight: 360)
    }

    private func isScopedExactPair(_ preview: BridgeHygienePreviewResult) -> Bool {
        guard preview.action == "merge", preview.before.count == 2 else { return false }
        let first = preview.before[0]
        let second = preview.before[1]
        return first.factId != second.factId
            && Set(preview.affectedFactIds) == Set([first.factId, second.factId])
            && first.entityId == second.entityId
            && first.attribute == second.attribute
            && first.path != second.path
            && first.valueType == second.valueType
            && first.valueHash == second.valueHash
    }

    private var emptyScanDescription: String {
        if store.hiddenCleanupSuggestionCount > 0 {
            return "No visible choices. \(store.hiddenCleanupSuggestionCount) earlier choice is hidden for this installation."
        }
        if store.hygieneScan?.scan.partial == true {
            return "No duplicate was found in the checked portion. More memories remain unchecked."
        }
        return "No exact same-entity, same-field-name duplicate was found."
    }

    private func memoryLabel(_ index: Int) -> String {
        index == 0 ? "A" : "B"
    }

    private var confirmActionTitle: String {
        guard let pendingCommit else { return "Stop using duplicate" }
        return "Stop using memory \(pendingCommit.stopLabel)"
    }

    private var confirmActionMessage: String {
        guard let pendingCommit else { return "No memory will change without a current preview." }
        return "Memory \(pendingCommit.keepLabel) stays current. Memory \(pendingCommit.stopLabel) is retracted in a new append-only ledger event. Source files and audit history are preserved."
    }

    private var currentPreviewContexts: [HygieneCommitContext] {
        [store.hygienePreview, store.hygieneDecisionPreview]
            .compactMap { $0 }
            .map(HygieneCommitContext.init(preview:))
    }

    private func memoryCount(_ count: Int, verb: String) -> String {
        "\(count.formatted()) \(count == 1 ? "memory" : "memories") \(verb)"
    }
}
