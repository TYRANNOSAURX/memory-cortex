import SwiftUI

struct MemoriesView: View {
    @Bindable var store: AppStore

    var body: some View {
        HSplitView {
            memoryList
                .frame(minWidth: 300, idealWidth: 340, maxWidth: 420)
            Group {
                if let detail = store.selectedMemory {
                    MemoryDetailView(store: store, detail: detail)
                } else {
                    ContentUnavailableView(
                        "Select a memory",
                        systemImage: "brain.head.profile",
                        description: Text("Choose a memory to see its current value, source, and earlier versions.")
                    )
                }
            }
            .frame(minWidth: 560, maxWidth: .infinity, maxHeight: .infinity)
        }
        .navigationTitle("Memories")
    }

    private var memoryList: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                Text("Memories")
                    .font(.system(size: 25, weight: .semibold, design: .rounded))
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search memories", text: $store.searchText)
                        .textFieldStyle(.plain)
                        .onSubmit { Task { await store.searchMemories() } }
                        .accessibilityLabel("Search memories")
                    if !store.searchText.isEmpty {
                        Button {
                            store.searchText = ""
                            Task { await store.searchMemories() }
                        } label: { Image(systemName: "xmark.circle.fill") }
                            .buttonStyle(.plain)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("Clear search")
                    }
                }
                .padding(9)
                .background(.background, in: RoundedRectangle(cornerRadius: 8))
                .overlay { RoundedRectangle(cornerRadius: 8).stroke(.separator) }

                HStack {
                    Label("Source", systemImage: "tray.full")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Picker("Source", selection: Binding(
                        get: { store.memoryAuthorityFilter },
                        set: { filter in Task { await store.setMemoryAuthorityFilter(filter) } }
                    )) {
                        ForEach(MemoryAuthorityFilter.allCases) { filter in
                            Text(filter.title).tag(filter)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .fixedSize()
                    .accessibilityLabel("Filter memories by source")
                }
            }
            .padding(16)

            Divider()

            if let search = store.searchResult {
                searchList(search)
            } else if let page = store.memoryPage {
                browseList(page)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(.ultraThinMaterial)
    }

    private func browseList(_ page: BridgeMemoryListResult) -> some View {
        VStack(spacing: 0) {
            if page.partial {
                PartialResultsBanner(text: "This page stopped early to keep the app responsive. More memories may be available.")
            }
            List(page.memories, selection: Binding(
                get: { store.selectedMemoryID },
                set: { id in if let id { Task { await store.selectMemory(id) } } }
            )) { memory in
                MemorySummaryRow(memory: memory)
                    .tag(memory.factId)
            }
            .listStyle(.inset)

            HStack {
                Text("\(page.memories.count) loaded")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                if page.nextCursor != nil {
                    Button("Load more") { Task { await store.loadMoreMemories() } }
                        .disabled(store.isLoading)
                }
            }
            .padding(12)
        }
    }

    private func searchList(_ result: BridgeSearchResult) -> some View {
        VStack(spacing: 0) {
            if result.partial {
                PartialResultsBanner(text: "Search is incomplete. Try a more specific phrase to narrow the results.")
            }
            List(result.items, selection: Binding(
                get: { store.selectedMemoryID },
                set: { id in if let id { Task { await store.selectMemory(id) } } }
            )) { item in
                SearchResultRow(item: item)
                    .tag(item.documentId)
            }
            .listStyle(.inset)
            Text("\(result.items.count) results")
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
        }
    }
}

private struct MemorySummaryRow: View {
    let memory: BridgeFactSummary
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text(SafeDisplay.fieldLabel(memory.attribute))
                    .font(.callout.weight(.semibold))
                    .lineLimit(1)
                Spacer()
                if memory.status != "current" {
                    Text(memory.status.capitalized).font(.caption2).foregroundStyle(.secondary)
                }
            }
            Text(SafeDisplay.text(memory.valuePreview, limit: 220))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)
            HStack {
                if showTechnicalDetails {
                    Text(SafeDisplay.text(memory.entityId, limit: 60)).lineLimit(1)
                } else {
                    Text("Saved \(memory.assertedAt.cortexRelative)")
                }
                Spacer()
                Text(memory.authority.displayName)
            }
            .font(.caption2)
            .foregroundStyle(.tertiary)
        }
        .padding(.vertical, 7)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Open memory inspector")
    }
}

private struct SearchResultRow: View {
    let item: BridgeSearchResult.Item
    @AppStorage("showTechnicalDetails") private var showTechnicalDetails = false

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(SafeDisplay.text(item.title ?? "Memory", limit: 100))
                .font(.callout.weight(.semibold))
                .lineLimit(1)
            Text(SafeDisplay.text(item.excerpt, limit: 240))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(3)
            HStack {
                Text(item.matchKinds.map(matchLabel).joined(separator: " + "))
                Spacer()
                if showTechnicalDetails, let similarity = item.semanticSimilarity {
                    Text(similarity, format: .percent.precision(.fractionLength(0)))
                }
            }
            .font(.caption2)
            .foregroundStyle(.tertiary)
        }
        .padding(.vertical, 7)
        .accessibilityElement(children: .combine)
    }

    private func matchLabel(_ kind: String) -> String {
        switch kind {
        case "lexical": "Exact match"
        case "semantic": "Meaning match"
        default: "Match"
        }
    }
}

struct PartialResultsBanner: View {
    let text: String

    var body: some View {
        Label(text, systemImage: "exclamationmark.triangle")
            .font(.caption)
            .foregroundStyle(Color.cortexAmber)
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.cortexAmber.opacity(0.08))
            .accessibilityElement(children: .combine)
    }
}
