import SwiftUI

struct CorrectionSheet: View {
    let store: AppStore
    let context: MemoryMutationContext
    @Environment(\.dismiss) private var dismiss
    @State private var value: String
    @State private var isSaving = false

    init(store: AppStore, context: MemoryMutationContext) {
        self.store = store
        self.context = context
        _value = State(initialValue: context.reviewedValue)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Correct memory").font(.title2.weight(.semibold))
            Text("Saving creates a new version and keeps the previous value in history.")
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Label("If this memory changed after you opened it, Memory Cortex will stop and reload the newer version.", systemImage: "lock.shield")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextEditor(text: $value)
                .font(.body)
                .frame(minHeight: 180)
                .overlay { RoundedRectangle(cornerRadius: 8).stroke(.separator) }
                .accessibilityLabel("Corrected memory value")
            HStack {
                Text("\(value.utf16.count) / 8,000").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("Cancel") { dismiss() }
                Button("Save new version") {
                    isSaving = true
                    Task {
                        if await store.correctMemory(CorrectionDraft(value: value), context: context) { dismiss() }
                        isSaving = false
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || value.utf16.count > 8_000 || isSaving)
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .frame(width: 560)
    }
}

struct RetractionSheet: View {
    let store: AppStore
    let context: MemoryMutationContext
    @Environment(\.dismiss) private var dismiss
    @State private var reason = ""
    @State private var isSaving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("Stop agents using this memory", systemImage: "archivebox.fill")
                .font(.title2.weight(.semibold))
                .foregroundStyle(Color.cortexAmber)
            Text("Agents will stop using this memory. Its previous values and source record will remain in history. This does not erase the data.")
                .fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 5) {
                Text("Memory value you reviewed").font(.caption.weight(.semibold))
                Text(SafeDisplay.text(context.reviewedValue, limit: 1_000))
                    .font(.callout)
                    .textSelection(.enabled)
                    .lineLimit(5)
            }
            .cortexCard()
            Label("If this memory changed after you opened it, Memory Cortex will stop instead of applying an outdated decision.", systemImage: "lock.shield")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField("Why is this memory no longer active?", text: $reason, axis: .vertical)
                .lineLimit(3...6)
            HStack {
                Text("\(reason.utf16.count) / 512").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("Cancel") { dismiss() }
                Button("Stop using memory", role: .destructive) {
                    isSaving = true
                    Task {
                        if await store.retractMemory(reason: reason, context: context) { dismiss() }
                        isSaving = false
                    }
                }
                .disabled(reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || reason.utf16.count > 512 || isSaving)
            }
        }
        .padding(24)
        .frame(width: 520)
    }
}
