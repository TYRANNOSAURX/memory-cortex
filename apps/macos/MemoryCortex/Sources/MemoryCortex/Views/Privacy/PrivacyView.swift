import SwiftUI

struct PrivacyView: View {
    let store: AppStore
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false
    @State private var showDisableConfirmation = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                PageHeader(
                    title: "Privacy",
                    subtitle: "Control what appears in the app without removing memory history"
                )

                privacyLockCard
                dataBoundaryCard
                erasureCard
            }
            .padding(24)
            .frame(maxWidth: 960, alignment: .leading)
        }
        .navigationTitle("Privacy")
        .confirmationDialog(
            "Turn off privacy lock?",
            isPresented: $showDisableConfirmation,
            titleVisibility: .visible
        ) {
            Button("Authenticate and turn off") { Task { await store.disablePrivacyLock() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Memory values will remain visible whenever the app is unlocked and running.")
        }
    }

    private var privacyLockCard: some View {
        HStack(alignment: .top, spacing: 18) {
            Image(systemName: "lock.shield.fill")
                .font(.system(size: 32))
                .foregroundStyle(Color.cortexTeal)
                .frame(width: 54, height: 54)
                .background(Color.cortexTeal.opacity(0.1), in: RoundedRectangle(cornerRadius: 14))
            VStack(alignment: .leading, spacing: 8) {
                Text("App privacy lock").font(.title3.weight(.semibold))
                Text("When locked, the app hides memory values, sources, recent activity, decision items, and cleanup previews. Background memory services keep running.")
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack {
                    CapsuleLabel(
                        title: store.privacyLockEnabled ? "Enabled" : "Disabled",
                        systemImage: store.privacyLockEnabled ? "lock.fill" : "lock.open",
                        tint: store.privacyLockEnabled ? .cortexGreen : .secondary
                    )
                    Spacer()
                    if store.privacyLockEnabled {
                        Button("Turn off…") { showDisableConfirmation = true }
                    } else {
                        Button("Enable and lock now") { store.enablePrivacyLock() }
                            .buttonStyle(.borderedProminent)
                    }
                }
            }
        }
        .cortexCard()
    }

    private var dataBoundaryCard: some View {
        VStack(alignment: .leading, spacing: 13) {
            Text("Where your memory runs").font(.title3.weight(.semibold))
            LabeledContent("Setup", value: profileLabel)
            LabeledContent("Memory database", value: "Stored outside the app and opened only by the local engine")
            LabeledContent("Source references", value: "Hidden from this app")
            Text("The selected setup determines whether a model runs on this Mac or through an external model service. The setup label alone is not a privacy promise.")
                .font(.caption)
                .foregroundStyle(.secondary)

            if showTechnicalDetails {
                Divider()
                Text("Technical details").font(.headline)
                LabeledContent("Runtime profile", value: store.summary?.runtime.profile ?? store.hello?.profile ?? "Unavailable")
                LabeledContent("Bridge transport", value: "Local supervised stdio")
                LabeledContent("Database access", value: "No direct app access")
                LabeledContent("Space authority", value: "Opaque session-bound")
            }
        }
        .cortexCard()
    }

    private var profileLabel: String {
        switch store.summary?.runtime.profile ?? store.hello?.profile {
        case "codex-hybrid": "Local storage + Codex"
        case "exact-only": "Local exact search"
        case "openai-compatible": "Local storage + chosen provider"
        case .none: "Unavailable"
        case let .some(profile): profile.replacingOccurrences(of: "-", with: " ").capitalized
        }
    }

    private var erasureCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Permanent erasure", systemImage: "trash.slash.fill")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Color.cortexAmber)
            Text("Permanent deletion is not available here. Retracting a memory stops agents from using it but keeps its history. Full erasure must remove search copies, source files, connected-source access, and recoverable backups together.")
                .fixedSize(horizontal: false, vertical: true)
            Button("Permanent erasure unavailable", action: {})
                .disabled(true)
            Text("Use retraction when you only need agents to stop using a memory.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .cortexCard()
    }
}
