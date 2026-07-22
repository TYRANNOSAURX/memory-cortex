import SwiftUI

struct PageHeader: View {
    let title: String
    let subtitle: String
    var status: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.system(size: 30, weight: .semibold))
                Text(subtitle)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if let status {
                HStack(spacing: 7) {
                    StatusDot(status: status)
                    Text(status.capitalized)
                }
                .font(.callout)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

struct MetricTile: View {
    let label: String
    let value: String
    let detail: String
    let systemImage: String
    var tint: Color = .cortexTeal

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: systemImage)
                .font(.title2)
                .foregroundStyle(tint)
                .frame(width: 34, height: 34)
                .background(tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
            VStack(alignment: .leading, spacing: 2) {
                Text(value).font(.title3.weight(.semibold)).monospacedDigit()
                Text(label).font(.callout)
                Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
        .cortexCard()
    }
}
