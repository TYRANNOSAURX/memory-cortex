import SwiftUI

struct PrivacyLockedView: View {
    let store: AppStore

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "lock.shield.fill")
                .font(.system(size: 52, weight: .light))
                .foregroundStyle(Color.cortexTeal)
            Text("Memory content is locked")
                .font(.largeTitle.weight(.semibold))
            Text("Memory values, provenance, activity, decision candidates, and cleanup previews have been removed from this app’s memory until you authenticate.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 500)
            Button("Unlock") { Task { await store.unlockPrivacy() } }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .keyboardShortcut(.defaultAction)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(40)
        .accessibilityElement(children: .contain)
    }
}
