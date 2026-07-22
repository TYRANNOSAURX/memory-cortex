import Foundation
import XCTest
@testable import MemoryCortex

final class BridgeProtocolTests: XCTestCase {
    private let responseMethods: [String: String] = [
        "activity-recent.response.json": BridgeMethod.recentActivity,
        "hello.response.json": BridgeMethod.hello,
        "hygiene-commit.response.json": BridgeMethod.hygieneCommit,
        "hygiene-preview.response.json": BridgeMethod.hygienePreview,
        "hygiene-proposal.response.json": BridgeMethod.hygienePropose,
        "hygiene-scan.response.json": BridgeMethod.hygienePropose,
        "memory-correct.response.json": BridgeMethod.correctMemory,
        "memory-detail.response.json": BridgeMethod.memoryDetail,
        "memory-list.response.json": BridgeMethod.listMemories,
        "memory-promote.response.json": BridgeMethod.promoteMemory,
        "memory-retract.response.json": BridgeMethod.retractMemory,
        "memory-search.response.json": BridgeMethod.searchMemories,
        "mutation.response.json": BridgeMethod.correctMemory,
        "review-pending.response.json": BridgeMethod.pendingReview,
        "spaces-close.response.json": BridgeMethod.closeSpace,
        "spaces-open.response.json": BridgeMethod.openSpace,
        "system-summary.response.json": BridgeMethod.systemSummary,
    ]

    func testEveryGoldenResponseAndEventDecodesStrictly() throws {
        let directory = try fixtureDirectory()
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        let responses = files.filter { $0.lastPathComponent.hasSuffix(".response.json") }.sorted { $0.path < $1.path }
        let events = files.filter { $0.lastPathComponent.hasSuffix(".event.json") }.sorted { $0.path < $1.path }
        XCTAssertEqual(responses.count, 18)
        XCTAssertEqual(events.count, 2)

        for file in responses {
            let response = try BridgeCoding.decoder().decode(BridgeResponse.self, from: Data(contentsOf: file))
            if file.lastPathComponent == "error.response.json" {
                XCTAssertNil(response.result)
                XCTAssertEqual(response.error?.code, "operation_not_supported")
                continue
            }
            let method = try XCTUnwrap(responseMethods[file.lastPathComponent], "Missing method mapping for \(file.lastPathComponent)")
            let result = try XCTUnwrap(response.result)
            try BridgeResultValidator.validate(method: method, value: result)
            try decodeConcreteResult(result, method: method, filename: file.lastPathComponent)
        }

        for file in events {
            let event = try BridgeCoding.decoder().decode(BridgeEvent.self, from: Data(contentsOf: file))
            XCTAssertTrue(event.event == "memory.changed" || event.event == "protocol.fatal")
        }
    }

    func testResponseRejectsUnknownEnvelopeFieldAndResultErrorAmbiguity() {
        XCTAssertThrowsError(try BridgeCoding.decoder().decode(
            BridgeResponse.self,
            from: Data(#"{"id":"x","version":1,"result":{},"extra":true}"#.utf8)
        ))
        XCTAssertThrowsError(try BridgeCoding.decoder().decode(
            BridgeResponse.self,
            from: Data(#"{"id":"x","version":1,"result":{},"error":{"code":"internal","message":"x","retryable":false}}"#.utf8)
        ))
    }

    func testMethodValidatorRejectsUnknownNestedField() throws {
        let file = try fixtureDirectory().appending(path: "hello.response.json")
        let response = try BridgeCoding.decoder().decode(BridgeResponse.self, from: Data(contentsOf: file))
        guard case var .object(hello) = try XCTUnwrap(response.result),
              case var .array(spaces)? = hello["spaces"],
              case var .object(first)? = spaces.first
        else { return XCTFail("Golden hello shape changed") }
        first["untrusted"] = .bool(true)
        spaces[0] = .object(first)
        hello["spaces"] = .array(spaces)
        XCTAssertThrowsError(try BridgeResultValidator.validate(method: BridgeMethod.hello, value: .object(hello)))
    }

    func testMethodValidatorRejectsOversizedArraysAndOutOfRangeValues() throws {
        let file = try fixtureDirectory().appending(path: "memory-list.response.json")
        let response = try BridgeCoding.decoder().decode(BridgeResponse.self, from: Data(contentsOf: file))
        guard case var .object(list) = try XCTUnwrap(response.result),
              case let .array(memories)? = list["memories"],
              let first = memories.first,
              case var .object(fact) = first
        else { return XCTFail("Golden memory list shape changed") }

        list["memories"] = .array(Array(repeating: first, count: 101))
        XCTAssertThrowsError(try BridgeResultValidator.validate(method: BridgeMethod.listMemories, value: .object(list)))

        fact["confidence"] = .number(1.01)
        list["memories"] = .array([.object(fact)])
        XCTAssertThrowsError(try BridgeResultValidator.validate(method: BridgeMethod.listMemories, value: .object(list)))
    }

    func testValidatorRejectsMalformedValueHashAndMismatchedDuplicateProof() throws {
        let listFile = try fixtureDirectory().appending(path: "memory-list.response.json")
        let listResponse = try BridgeCoding.decoder().decode(BridgeResponse.self, from: Data(contentsOf: listFile))
        guard case var .object(list) = try XCTUnwrap(listResponse.result),
              case var .array(memories)? = list["memories"],
              case var .object(fact)? = memories.first
        else { return XCTFail("Golden memory list shape changed") }
        fact["valueHash"] = .string(String(repeating: "a", count: 64))
        memories[0] = .object(fact)
        list["memories"] = .array(memories)
        XCTAssertThrowsError(
            try BridgeResultValidator.validate(method: BridgeMethod.listMemories, value: .object(list))
        )

        let proposalFile = try fixtureDirectory().appending(path: "hygiene-proposal.response.json")
        let proposalResponse = try BridgeCoding.decoder().decode(
            BridgeResponse.self,
            from: Data(contentsOf: proposalFile)
        )
        guard case var .object(proposal) = try XCTUnwrap(proposalResponse.result),
              case var .object(proof)? = proposal["duplicateProof"],
              case var .object(retained)? = proof["retained"]
        else { return XCTFail("Golden duplicate proof shape changed") }
        retained["valueHash"] = .string("sha256:" + String(repeating: "b", count: 64))
        proof["retained"] = .object(retained)
        proposal["duplicateProof"] = .object(proof)
        XCTAssertThrowsError(
            try BridgeResultValidator.validate(method: BridgeMethod.hygienePropose, value: .object(proposal))
        )
    }

    func testUnsafeIntegralDoubleAndOversizedFrameFailClosed() throws {
        XCTAssertThrowsError(try BridgeCoding.decoder().decode(JSONValue.self, from: Data("9007199254740992.5".utf8)))
        XCTAssertThrowsError(try BridgeCoding.decoder().decode(JSONValue.self, from: Data("9007199254740992".utf8)))
        XCTAssertThrowsError(try BridgeCoding.decoder().decode(JSONValue.self, from: Data("-9007199254740992".utf8)))
        XCTAssertThrowsError(try BridgeCoding.encoder().encode(JSONValue.integer(9_007_199_254_740_992)))
        XCTAssertThrowsError(try BridgeCoding.encoder().encode(JSONValue.integer(Int64.min)))
        XCTAssertThrowsError(try BridgeCoding.encoder().encode(JSONValue.number(9_007_199_254_740_992)))
        XCTAssertThrowsError(try BridgeCoding.encoder().encode(JSONValue.number(.infinity)))
        XCTAssertNoThrow(try BridgeCoding.encoder().encode(JSONValue.integer(9_007_199_254_740_991)))

        var framer = BridgeLineFramer()
        for _ in 0..<BridgeLineFramer.maximumLineBytes { _ = try framer.append(0x61) }
        XCTAssertThrowsError(try framer.append(0x62))
    }

    func testEmptyNDJSONFrameIsProtocolViolation() {
        var framer = BridgeLineFramer()
        XCTAssertThrowsError(try framer.append(0x0A)) { error in
            XCTAssertEqual(error as? CortexBridgeError, .malformedMessage)
        }
    }

    func testRecursiveJSONBudgetsRejectDepthNodesAndOversizedFactValue() throws {
        var depth24: JSONValue = .null
        for _ in 0..<24 { depth24 = .array([depth24]) }
        XCTAssertNoThrow(try depth24.validateProtocolBudget())

        let depth25 = JSONValue.array([depth24])
        XCTAssertThrowsError(try depth25.validateProtocolBudget())

        let tenThousandNodes = JSONValue.array(Array(repeating: .null, count: 9_999))
        XCTAssertNoThrow(try tenThousandNodes.validateProtocolBudget())
        let tenThousandAndOneNodes = JSONValue.array(Array(repeating: .null, count: 10_000))
        XCTAssertThrowsError(try tenThousandAndOneNodes.validateProtocolBudget())

        let keyAtLimit = String(repeating: "😀", count: 256)
        XCTAssertEqual(keyAtLimit.utf16.count, 512)
        XCTAssertNoThrow(try JSONValue.object([keyAtLimit: .null]).validateProtocolBudget())
        let keyOverLimit = String(repeating: "😀", count: 257)
        XCTAssertThrowsError(try JSONValue.object([keyOverLimit: .null]).validateProtocolBudget())

        let oversizedFactValue = JSONValue.object([
            "type": .string("string"),
            "value": .string(String(repeating: "a", count: BridgeProtocolLimits.maximumFactValueBytes)),
        ])
        XCTAssertThrowsError(try oversizedFactValue.validateFactValueBudget())

        let slashHeavyFactValue = JSONValue.object([
            "type": .string("string"),
            "value": .string(String(repeating: "/", count: 70_000)),
        ])
        XCTAssertNoThrow(
            try slashHeavyFactValue.validateFactValueBudget(),
            "FactValue sizing must match JSON.stringify without escaping slashes"
        )

        let hygieneCorrection = JSONValue.object([
            "action": .string("correct"),
            "factId": .string("fact-test"),
            "value": oversizedFactValue,
        ])
        XCTAssertThrowsError(
            try StdioCortexBridgeClient.validateOutboundParameters(
                method: BridgeMethod.hygienePropose,
                params: hygieneCorrection
            )
        )
    }

    func testTimestampValidationRejectsInvalidCalendarAndTenFractionalDigits() {
        for valid in [
            "2024-02-29T23:59:59.123456789+14:00",
            "2024-02-29T23:59:59+18:00",
            "2024-02-29T23:59:59-18:00",
        ] {
            XCTAssertTrue(BridgeTimestamp.isValid(valid), valid)
            XCTAssertNotNil(BridgeTimestamp.decode(valid), valid)
        }

        for invalid in [
            "2024-02-30T12:00:00Z",
            "2023-02-29T12:00:00Z",
            "2024-01-01T12:00:00.1234567890Z",
            "2024-01-01T24:00:00Z",
            "2024-01-01T12:00:00+18:01",
            "2024-01-01T12:00:00-18:01",
            "2024-01-01T12:00:00+23:59",
            "2024-01-01T12:00:00+24:00",
        ] {
            XCTAssertFalse(BridgeTimestamp.isValid(invalid), invalid)
            XCTAssertThrowsError(try BridgeCoding.decoder().decode(Date.self, from: Data("\"\(invalid)\"".utf8)))
        }
    }

    func testValidatorUsesUTF16StringBoundsAndCapsHealthComponents() throws {
        let helloFile = try fixtureDirectory().appending(path: "hello.response.json")
        let helloResponse = try BridgeCoding.decoder().decode(BridgeResponse.self, from: Data(contentsOf: helloFile))
        guard case var .object(hello) = try XCTUnwrap(helloResponse.result) else {
            return XCTFail("Golden hello shape changed")
        }
        hello["bridgeVersion"] = .string(String(repeating: "😀", count: 32))
        XCTAssertNoThrow(try BridgeResultValidator.validate(method: BridgeMethod.hello, value: .object(hello)))
        hello["bridgeVersion"] = .string(String(repeating: "😀", count: 33))
        XCTAssertThrowsError(try BridgeResultValidator.validate(method: BridgeMethod.hello, value: .object(hello)))

        let summaryFile = try fixtureDirectory().appending(path: "system-summary.response.json")
        let summaryResponse = try BridgeCoding.decoder().decode(BridgeResponse.self, from: Data(contentsOf: summaryFile))
        guard case var .object(summary) = try XCTUnwrap(summaryResponse.result),
              case var .object(health)? = summary["health"],
              case let .array(components)? = health["components"],
              let component = components.first
        else { return XCTFail("Golden summary shape changed") }
        health["components"] = .array(Array(repeating: component, count: 129))
        summary["health"] = .object(health)
        XCTAssertThrowsError(try BridgeResultValidator.validate(method: BridgeMethod.systemSummary, value: .object(summary)))
    }

    func testRealProcessPipeReadersCannotStarveHelloWriter() async throws {
        let responder = #"""
        while IFS= read -r line; do
          id="$(/usr/bin/printf '%s\n' "$line" | /usr/bin/sed -E 's/.*"id":"([^"]+)".*/\1/')"
          /usr/bin/printf '{"id":"%s","version":1,"result":{"protocol":"memory-cortex/native-app","protocolVersion":1,"bridgeVersion":"test-1","profile":"exact-only","spaces":[{"spaceHandle":"opaque-test","displayName":"Test"}],"capabilities":["spaces.sessions","system.summary","activity.recent","memories.read","memories.versioned-write","review.pending","hygiene.preview","hygiene.atomic-single-fact"],"limitations":["live-processing-unavailable","atomic-merge-unavailable"]}}\n' "$id"
        done
        """#

        for _ in 0..<12 {
            let client = StdioCortexBridgeClient(configuration: .testing(
                nodeURL: URL(fileURLWithPath: "/bin/sh"),
                cliURL: URL(fileURLWithPath: "/dev/null"),
                arguments: ["-c", responder],
                environment: ["PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"]
            ))
            let hello = try await client.connect()
            XCTAssertEqual(hello.bridgeVersion, "test-1")
            await client.stop()
            await Task.yield()
        }
    }

    func testRemoteErrorsNeverExposeBridgeMessage() {
        let error = CortexBridgeError.remote(code: "internal", retryable: false)
        XCTAssertEqual(error.errorDescription, "The local memory engine hit an internal error.")
        XCTAssertEqual(
            error.displayDescription,
            "The local memory engine hit an internal error. [MC-ENGINE-INTERNAL]"
        )
        XCTAssertFalse(error.errorDescription?.contains("database") == true)
    }

    func testBundledLaunchRejectsEngineSymlinkEscape() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: "MemoryCortexBundleTest-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let bundleURL = root.appending(path: "Tampered.bundle")
        let contents = bundleURL.appending(path: "Contents")
        let resources = contents.appending(path: "Resources")
        let externalEngine = root.appending(path: "ExternalEngine")
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: externalEngine.appending(path: "cli"), withIntermediateDirectories: true)
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: externalEngine.appending(path: "node"))
        try Data("// tampered\n".utf8).write(to: externalEngine.appending(path: "cli/bin.js"))
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: externalEngine.appending(path: "node").path)
        let info: [String: Any] = [
            "CFBundleIdentifier": "org.memory-cortex.tests.tampered",
            "CFBundleName": "Tampered",
            "CFBundlePackageType": "BNDL",
            "CFBundleVersion": "1",
        ]
        let plist = try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
        try plist.write(to: contents.appending(path: "Info.plist"))
        try FileManager.default.createSymbolicLink(
            at: resources.appending(path: "Engine"),
            withDestinationURL: externalEngine
        )
        let bundle = try XCTUnwrap(Bundle(path: bundleURL.path))
        XCTAssertThrowsError(try BridgeLaunchConfiguration.bundled(bundle: bundle, defaults: UserDefaults.standard))
    }

    private func decodeConcreteResult(_ value: JSONValue, method: String, filename: String) throws {
        let data = try BridgeCoding.encoder().encode(value)
        let decoder = BridgeCoding.decoder()
        switch method {
        case BridgeMethod.hello: _ = try decoder.decode(BridgeHelloResult.self, from: data)
        case BridgeMethod.openSpace: _ = try decoder.decode(BridgeOpenSpaceResult.self, from: data)
        case BridgeMethod.closeSpace: _ = try decoder.decode(BridgeCloseSpaceResult.self, from: data)
        case BridgeMethod.systemSummary: _ = try decoder.decode(BridgeSystemSummaryResult.self, from: data)
        case BridgeMethod.recentActivity: _ = try decoder.decode(BridgeActivityResult.self, from: data)
        case BridgeMethod.listMemories: _ = try decoder.decode(BridgeMemoryListResult.self, from: data)
        case BridgeMethod.searchMemories: _ = try decoder.decode(BridgeSearchResult.self, from: data)
        case BridgeMethod.memoryDetail: _ = try decoder.decode(BridgeMemoryDetailResult.self, from: data)
        case BridgeMethod.pendingReview: _ = try decoder.decode(BridgePendingResult.self, from: data)
        case BridgeMethod.hygienePropose:
            if filename == "hygiene-scan.response.json" {
                _ = try decoder.decode(BridgeHygieneScanResult.self, from: data)
            } else {
                _ = try decoder.decode(BridgeHygieneProposal.self, from: data)
            }
        case BridgeMethod.hygienePreview: _ = try decoder.decode(BridgeHygienePreviewResult.self, from: data)
        case BridgeMethod.correctMemory, BridgeMethod.promoteMemory, BridgeMethod.retractMemory, BridgeMethod.hygieneCommit:
            _ = try decoder.decode(BridgeMutationResult.self, from: data)
        default: XCTFail("Unhandled method \(method)")
        }
    }

    private func fixtureDirectory() throws -> URL {
        var cursor = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while cursor.path != "/" {
            let candidate = cursor.appending(path: "packages/native-app-bridge/test/fixtures/protocol-v1", directoryHint: .isDirectory)
            if FileManager.default.fileExists(atPath: candidate.path) { return candidate }
            cursor.deleteLastPathComponent()
        }
        throw CocoaError(.fileNoSuchFile)
    }

}
