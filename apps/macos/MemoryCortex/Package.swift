// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "MemoryCortex",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "MemoryCortex", targets: ["MemoryCortex"]),
    ],
    targets: [
        .executableTarget(
            name: "MemoryCortex",
            path: "Sources/MemoryCortex",
            swiftSettings: [
                .enableUpcomingFeature("StrictConcurrency"),
            ]
        ),
        .testTarget(
            name: "MemoryCortexTests",
            dependencies: ["MemoryCortex"],
            path: "Tests/MemoryCortexTests"
        ),
    ]
)
