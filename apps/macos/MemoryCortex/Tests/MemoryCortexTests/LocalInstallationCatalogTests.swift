import Foundation
import XCTest
@testable import MemoryCortex

@MainActor
final class LocalInstallationCatalogTests: XCTestCase {
    func testDiscoveryFindsPrivateCanonicalConfigsAndBuildsFriendlyLabels() throws {
        let root = try makePrivateDirectory()
        defer { try? FileManager.default.removeItem(at: root.deletingLastPathComponent()) }

        try writeConfig(id: "archive", profile: "exact-only", spaceNames: ["Archive"], in: root)
        try writeConfig(
            id: "workspace",
            profile: "codex-hybrid",
            spaceNames: ["Workspace", "Reference"],
            in: root
        )

        let found = LocalInstallationDiscovery.discover(in: root)

        XCTAssertEqual(found.map(\.id), ["archive", "workspace"])
        XCTAssertEqual(found[0].title, "Archive")
        XCTAssertEqual(found[0].detail, "Local exact search · 1 memory space")
        XCTAssertEqual(found[1].title, "Workspace + 1 more")
        XCTAssertEqual(found[1].profile, .codexHybrid)
    }

    func testDiscoveryRejectsMismatchesSymlinksUnknownFieldsAndLoosePermissions() throws {
        let parent = FileManager.default.temporaryDirectory
            .appending(path: "MemoryCortexInstallationTests-\(UUID().uuidString)", directoryHint: .isDirectory)
        let root = parent.appending(path: "state", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: parent) }

        try writeConfig(id: "usable", profile: "exact-only", spaceNames: ["Usable"], in: root)
        try writeConfig(id: "different", profile: "exact-only", spaceNames: ["Mismatch"], in: root, fileID: "mismatch")
        try writeConfig(id: "unknown", profile: "exact-only", spaceNames: ["Unknown"], in: root, extra: ["unexpected": true])
        try writeConfig(id: "loose", profile: "exact-only", spaceNames: ["Loose"], in: root, permissions: 0o644)

        let outside = parent.appending(path: "linked-source.json")
        let linkedData = try configData(id: "linked", profile: "exact-only", spaceNames: ["Linked"], dataRoot: parent)
        XCTAssertTrue(FileManager.default.createFile(atPath: outside.path, contents: linkedData, attributes: [.posixPermissions: 0o600]))
        try FileManager.default.createSymbolicLink(
            at: root.appending(path: "linked.local.json"),
            withDestinationURL: outside
        )

        XCTAssertEqual(LocalInstallationDiscovery.discover(in: root).map(\.id), ["usable"])
    }

    func testDiscoveryRequiresThePrivateOwnedStateBoundary() throws {
        let root = try makePrivateDirectory()
        defer { try? FileManager.default.removeItem(at: root.deletingLastPathComponent()) }
        try writeConfig(id: "primary", profile: "exact-only", spaceNames: ["Primary"], in: root)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: root.path)

        XCTAssertTrue(LocalInstallationDiscovery.discover(in: root).isEmpty)
    }

    func testDiscoveryRejectsBothConfigsThatShareTheSameCanonicalDataRoot() throws {
        let root = try makePrivateDirectory()
        defer { try? FileManager.default.removeItem(at: root.deletingLastPathComponent()) }
        let shared = root.appending(path: "shared", directoryHint: .isDirectory)
        try makeInstalledDataRoot(shared)

        try writeConfig(id: "first", profile: "exact-only", spaceNames: ["First"], in: root, dataRoot: shared)
        try writeConfig(id: "second", profile: "exact-only", spaceNames: ["Second"], in: root, dataRoot: shared)
        try writeConfig(id: "independent", profile: "exact-only", spaceNames: ["Independent"], in: root)

        XCTAssertEqual(LocalInstallationDiscovery.discover(in: root).map(\.id), ["independent"])
    }

    func testDiscoveryRejectsBothConfigsWhoseCanonicalDataRootsAreNested() throws {
        let root = try makePrivateDirectory()
        defer { try? FileManager.default.removeItem(at: root.deletingLastPathComponent()) }
        let parent = root.appending(path: "parent", directoryHint: .isDirectory)
        let child = parent.appending(path: "child", directoryHint: .isDirectory)
        try makeInstalledDataRoot(parent)
        try makeInstalledDataRoot(child)

        try writeConfig(id: "parent", profile: "exact-only", spaceNames: ["Parent"], in: root, dataRoot: parent)
        try writeConfig(id: "child", profile: "exact-only", spaceNames: ["Child"], in: root, dataRoot: child)
        try writeConfig(id: "separate", profile: "exact-only", spaceNames: ["Separate"], in: root)

        XCTAssertEqual(LocalInstallationDiscovery.discover(in: root).map(\.id), ["separate"])
    }

    func testDiscoveryRejectsSymlinkAndMissingOrUninstalledDataRoots() throws {
        let root = try makePrivateDirectory()
        defer { try? FileManager.default.removeItem(at: root.deletingLastPathComponent()) }
        let installed = root.appending(path: "installed", directoryHint: .isDirectory)
        let linked = root.appending(path: "linked", directoryHint: .isDirectory)
        let empty = root.appending(path: "empty", directoryHint: .isDirectory)
        let missing = root.appending(path: "missing", directoryHint: .isDirectory)
        try makeInstalledDataRoot(installed)
        try FileManager.default.createSymbolicLink(at: linked, withDestinationURL: installed)
        try FileManager.default.createDirectory(at: empty, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])

        try writeConfig(id: "symlink", profile: "exact-only", spaceNames: ["Symlink"], in: root, dataRoot: linked)
        try writeConfig(id: "empty", profile: "exact-only", spaceNames: ["Empty"], in: root, dataRoot: empty)
        try writeConfig(id: "missing", profile: "exact-only", spaceNames: ["Missing"], in: root, dataRoot: missing)
        try writeConfig(id: "valid", profile: "exact-only", spaceNames: ["Valid"], in: root)

        XCTAssertEqual(LocalInstallationDiscovery.discover(in: root).map(\.id), ["valid"])
    }

    func testDiscoveryRejectsLooseDataRootAndLedgerPermissions() throws {
        let root = try makePrivateDirectory()
        defer { try? FileManager.default.removeItem(at: root.deletingLastPathComponent()) }
        let looseRoot = root.appending(path: "loose-root", directoryHint: .isDirectory)
        let looseLedger = root.appending(path: "loose-ledger", directoryHint: .isDirectory)
        try makeInstalledDataRoot(looseRoot)
        try makeInstalledDataRoot(looseLedger)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: looseRoot.path)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o644],
            ofItemAtPath: looseLedger.appending(path: "cortex.sqlite").path
        )

        try writeConfig(id: "loose-root", profile: "exact-only", spaceNames: ["Loose root"], in: root, dataRoot: looseRoot)
        try writeConfig(id: "loose-ledger", profile: "exact-only", spaceNames: ["Loose ledger"], in: root, dataRoot: looseLedger)
        try writeConfig(id: "valid", profile: "exact-only", spaceNames: ["Valid"], in: root)

        XCTAssertEqual(LocalInstallationDiscovery.discover(in: root).map(\.id), ["valid"])
    }

    func testSwitchPersistsSelectionAndReconnectsImmediately() async {
        let suite = "MemoryCortexInstallationSelectionTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        defaults.set("primary", forKey: "installID")
        defer { defaults.removePersistentDomain(forName: suite) }
        let bridge = MockCortexBridgeClient()
        let store = AppStore(
            bridge: bridge,
            authenticator: ImmediatePrivacyAuthenticator(),
            notificationDelivery: RecordingCortexNotificationDelivery(),
            defaults: defaults
        )
        await store.start()
        let requestsBeforeSwitch = await bridge.requests.count

        await store.switchInstallation(to: "secondary")

        XCTAssertEqual(defaults.string(forKey: "installID"), "secondary")
        XCTAssertEqual(store.configuredInstallationID, "secondary")
        XCTAssertEqual(store.connectionState, .connected)
        let requestsAfterSwitch = await bridge.requests.count
        XCTAssertGreaterThan(requestsAfterSwitch, requestsBeforeSwitch)

        await store.switchInstallation(to: "invalid/id")
        XCTAssertEqual(store.configuredInstallationID, "secondary")
        XCTAssertEqual(defaults.string(forKey: "installID"), "secondary")
        await store.shutdown()
    }

    func testSwitchClearsThePreviousInstallationBeforeBridgeShutdownCompletes() async {
        let suite = "MemoryCortexInstallationIsolationTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        defaults.set("primary", forKey: "installID")
        defer { defaults.removePersistentDomain(forName: suite) }
        let bridge = MockCortexBridgeClient()
        let store = AppStore(
            bridge: bridge,
            authenticator: ImmediatePrivacyAuthenticator(),
            notificationDelivery: RecordingCortexNotificationDelivery(),
            defaults: defaults
        )
        await store.start()
        XCTAssertNotNil(store.summary)
        await bridge.suspendNextStop()

        let switchTask = Task { await store.switchInstallation(to: "secondary") }
        for _ in 0..<1_000 {
            if await bridge.stopIsSuspended { break }
            await Task.yield()
        }
        let stopIsSuspended = await bridge.stopIsSuspended
        XCTAssertTrue(stopIsSuspended)
        XCTAssertEqual(store.configuredInstallationID, "secondary")
        XCTAssertEqual(store.connectionState, .connecting)
        XCTAssertNil(store.activeSession)
        XCTAssertNil(store.summary)
        XCTAssertNil(store.activity)

        await bridge.resumeSuspendedStop()
        await switchTask.value
        XCTAssertEqual(store.connectionState, .connected)
        await store.shutdown()
    }

    func testLatestInstallationSwitchWinsWhenAnEarlierStopIsStillPending() async {
        let suite = "MemoryCortexInstallationRaceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        defaults.set("primary", forKey: "installID")
        defer { defaults.removePersistentDomain(forName: suite) }
        let bridge = MockCortexBridgeClient()
        let store = AppStore(
            bridge: bridge,
            authenticator: ImmediatePrivacyAuthenticator(),
            notificationDelivery: RecordingCortexNotificationDelivery(),
            defaults: defaults
        )
        await store.start()
        await bridge.suspendNextStop()

        let earlierSwitch = Task { await store.switchInstallation(to: "secondary") }
        for _ in 0..<1_000 {
            if await bridge.stopIsSuspended { break }
            await Task.yield()
        }
        let latestSwitch = Task { await store.switchInstallation(to: "tertiary") }
        await latestSwitch.value
        XCTAssertEqual(store.configuredInstallationID, "tertiary")
        XCTAssertEqual(store.connectionState, .connected)

        await bridge.resumeSuspendedStop()
        await earlierSwitch.value
        XCTAssertEqual(store.configuredInstallationID, "tertiary")
        XCTAssertEqual(store.connectionState, .connected)
        await store.shutdown()
    }

    private func makePrivateDirectory() throws -> URL {
        let parent = FileManager.default.temporaryDirectory
            .appending(path: "MemoryCortexInstallationTests-\(UUID().uuidString)", directoryHint: .isDirectory)
        let root = parent.appending(path: "state", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(
            at: root,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        return root
    }

    private func writeConfig(
        id: String,
        profile: String,
        spaceNames: [String],
        in root: URL,
        fileID: String? = nil,
        extra: [String: Any] = [:],
        permissions: Int = 0o600,
        dataRoot: URL? = nil
    ) throws {
        let resolvedDataRoot = dataRoot ?? root.appending(path: "data-\(id)", directoryHint: .isDirectory)
        if dataRoot == nil {
            try makeInstalledDataRoot(resolvedDataRoot)
        }
        var object = try XCTUnwrap(
            JSONSerialization.jsonObject(
                with: configData(id: id, profile: profile, spaceNames: spaceNames, dataRoot: resolvedDataRoot)
            ) as? [String: Any]
        )
        extra.forEach { object[$0.key] = $0.value }
        let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        let path = root.appending(path: "\(fileID ?? id).local.json")
        XCTAssertTrue(FileManager.default.createFile(
            atPath: path.path,
            contents: data,
            attributes: [.posixPermissions: permissions]
        ))
    }

    private func configData(
        id: String,
        profile: String,
        spaceNames: [String],
        dataRoot: URL
    ) throws -> Data {
        var config: [String: Any] = [
            "format": "memory-cortex/local-runtime-config",
            "version": 1,
            "installId": id,
            "profile": profile,
            "dataRoot": dataRoot.path,
            "createdAt": "2026-01-02T03:04:05.000Z",
            "spaces": spaceNames.enumerated().map { index, name in
                [
                    "key": "space-\(index + 1)",
                    "displayName": name,
                    "spaceId": "urn:memory-cortex:test:\(id):\(index + 1)",
                ]
            },
            "clients": ["generic-mcp"],
            "transcriptRoots": [],
            "folders": [],
        ]
        if profile == "codex-hybrid" {
            config["embedding"] = [
                "provider": "ollama",
                "baseUrl": "http://127.0.0.1:11434",
                "model": "embedding-model",
                "dimensions": 768,
                "generation": 1,
            ]
            config["extraction"] = [
                "provider": "codex-cli",
                "model": "extraction-model",
                "reasoningEffort": "low",
            ]
        }
        return try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
    }

    private func makeInstalledDataRoot(_ root: URL) throws {
        try FileManager.default.createDirectory(
            at: root,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let ledger = root.appending(path: "cortex.sqlite")
        if !FileManager.default.fileExists(atPath: ledger.path) {
            XCTAssertTrue(FileManager.default.createFile(
                atPath: ledger.path,
                contents: Data(),
                attributes: [.posixPermissions: 0o600]
            ))
        }
    }
}
