import Darwin
import Foundation

protocol CortexBridgeClient: Sendable {
    func connect() async throws -> BridgeHelloResult
    func openSpace(spaceHandle: String) async throws -> BridgeOpenSpaceResult
    func closeSpace(sessionToken: String) async
    func scopedRequest(method: String, sessionToken: String, params: JSONValue) async throws -> JSONValue
    func events() async -> AsyncStream<BridgeEvent>
    func stop() async
}

enum CortexBridgeError: LocalizedError, Equatable, Sendable {
    case bundleInvalid
    case launchFailed
    case processExited
    case malformedMessage
    case incompatibleProtocol
    case missingCapability
    case requestTimedOut
    case tooManyRequests
    case notConnected
    case remote(code: String, retryable: Bool)

    /// Stable, content-free codes suitable for UI support messages and
    /// unified logging. Remote messages are deliberately never included.
    var diagnosticCode: String {
        switch self {
        case .bundleInvalid: "MC-BRIDGE-001"
        case .launchFailed: "MC-BRIDGE-002"
        case .processExited: "MC-BRIDGE-003"
        case .requestTimedOut: "MC-BRIDGE-004"
        case .tooManyRequests: "MC-BRIDGE-005"
        case .notConnected: "MC-BRIDGE-006"
        case .malformedMessage: "MC-PROTOCOL-001"
        case .incompatibleProtocol: "MC-PROTOCOL-002"
        case .missingCapability: "MC-PROTOCOL-003"
        case let .remote(code, _):
            switch code {
            case "conflict": "MC-ENGINE-CONFLICT"
            case "handshake_required": "MC-ENGINE-HANDSHAKE"
            case "internal": "MC-ENGINE-INTERNAL"
            case "invalid_request": "MC-ENGINE-REQUEST"
            case "method_not_found": "MC-ENGINE-METHOD"
            case "not_found": "MC-ENGINE-NOT-FOUND"
            case "operation_not_supported": "MC-ENGINE-UNSUPPORTED"
            case "session_required": "MC-ENGINE-SESSION-REQUIRED"
            case "session_unavailable": "MC-ENGINE-SESSION-UNAVAILABLE"
            case "stale_precondition": "MC-ENGINE-STALE"
            case "temporarily_unavailable": "MC-ENGINE-TEMPORARY"
            default: "MC-ENGINE-UNKNOWN"
            }
        }
    }

    var displayDescription: String {
        "\(errorDescription ?? "Memory Cortex could not complete the operation.") [\(diagnosticCode)]"
    }

    var errorDescription: String? {
        switch self {
        case .bundleInvalid: "The bundled Memory Cortex engine is missing or invalid."
        case .launchFailed: "The local Memory Cortex engine could not start."
        case .processExited: "The selected local installation is unavailable."
        case .malformedMessage: "The local engine sent an invalid response and was stopped."
        case .incompatibleProtocol: "The app and local engine versions are incompatible."
        case .missingCapability: "This engine does not provide the required safe memory controls."
        case .requestTimedOut: "The local engine did not respond in time."
        case .tooManyRequests: "Memory Cortex is busy. Try again in a moment."
        case .notConnected: "Memory Cortex is not connected."
        case let .remote(code, _): Self.remoteMessage(for: code)
        }
    }

    private static func remoteMessage(for code: String) -> String {
        switch code {
        case "conflict": "That memory changed. Reload it before trying again."
        case "invalid_request": "The requested operation is not valid."
        case "method_not_found": "This control is unavailable in the installed engine."
        case "not_found": "That memory is no longer available."
        case "operation_not_supported": "This operation is not supported safely yet."
        case "handshake_required": "The local engine requires a new compatible handshake."
        case "session_required", "session_unavailable": "The selected space session is no longer available."
        case "stale_precondition": "The preview is stale. Generate a new preview before committing."
        case "temporarily_unavailable": "Memory Cortex is temporarily unavailable."
        case "internal": "The local memory engine hit an internal error."
        default: "Memory Cortex could not complete the operation."
        }
    }
}

struct BridgeLaunchConfiguration: Equatable, Sendable {
    let nodeURL: URL
    let cliURL: URL
    let arguments: [String]
    let environment: [String: String]

    static func bundled(bundle: Bundle = .main, defaults: UserDefaults = .standard) throws -> Self {
        guard let resources = bundle.resourceURL else { throw CortexBridgeError.bundleInvalid }
        let engine = resources.appending(path: "Engine", directoryHint: .isDirectory)
        try validateNoSymlinkComponents(engine, relativeTo: resources)
        let resolvedResources = resources.resolvingSymlinksInPath().standardizedFileURL.path
        let resolvedEngine = engine.resolvingSymlinksInPath().standardizedFileURL.path
        guard resolvedEngine.hasPrefix(resolvedResources + "/"),
              (try engine.resourceValues(forKeys: [.isDirectoryKey])).isDirectory == true
        else { throw CortexBridgeError.bundleInvalid }
        let node = engine.appending(path: "node")
        let cli = engine.appending(path: "cli/bin.js")
        try validateBundledFile(node, within: engine, executable: true)
        try validateBundledFile(cli, within: engine, executable: false)

        let configuredID = defaults.string(forKey: "installID") ?? "default"
        let installID = LocalInstallation.isValidID(configuredID) ? configuredID : "default"

        return Self(
            nodeURL: node,
            cliURL: cli,
            arguments: [cli.path, "app-bridge", "--protocol", "1", "--install-id", installID],
            environment: allowlistedEnvironment()
        )
    }

#if DEBUG
    static func testing(nodeURL: URL, cliURL: URL, arguments: [String], environment: [String: String] = [:]) -> Self {
        Self(nodeURL: nodeURL, cliURL: cliURL, arguments: arguments, environment: environment)
    }
#endif

    private static func validateBundledFile(_ file: URL, within engine: URL, executable: Bool) throws {
        try validateNoSymlinkComponents(file, relativeTo: engine)
        let trustedRoot = engine.resolvingSymlinksInPath().standardizedFileURL.path
        let resolved = file.resolvingSymlinksInPath().standardizedFileURL
        guard resolved.path.hasPrefix(trustedRoot + "/") else { throw CortexBridgeError.bundleInvalid }
        let attributes = try FileManager.default.attributesOfItem(atPath: resolved.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular,
              let permissions = attributes[.posixPermissions] as? NSNumber,
              permissions.intValue & 0o022 == 0,
              let owner = attributes[.ownerAccountID] as? NSNumber,
              owner.uint32Value == 0 || owner.uint32Value == getuid(),
              !executable || FileManager.default.isExecutableFile(atPath: resolved.path)
        else { throw CortexBridgeError.bundleInvalid }
    }

    private static func validateNoSymlinkComponents(_ target: URL, relativeTo root: URL) throws {
        let root = root.standardizedFileURL
        let target = target.standardizedFileURL
        guard target.path.hasPrefix(root.path + "/") else { throw CortexBridgeError.bundleInvalid }
        let suffix = target.path.dropFirst(root.path.count + 1)
        var cursor = root
        for component in suffix.split(separator: "/") {
            cursor.append(path: String(component))
            let values = try cursor.resourceValues(forKeys: [.isSymbolicLinkKey])
            guard values.isSymbolicLink != true else { throw CortexBridgeError.bundleInvalid }
        }
    }

    private static func allowlistedEnvironment() -> [String: String] {
        let source = ProcessInfo.processInfo.environment
        var result = ["PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"]
        for key in ["HOME", "TMPDIR", "USER", "LOGNAME", "LC_ALL", "TZ"] {
            guard let value = source[key], value.count <= 1_024, !value.contains("\0") else { continue }
            if (key == "HOME" || key == "TMPDIR"), !value.hasPrefix("/") { continue }
            result[key] = value
        }
        return result
    }
}

private actor BoundedBridgeWriter {
    private var handle: FileHandle?

    init(handle: FileHandle) { self.handle = handle }

    func write(_ data: Data) throws {
        guard let handle else { throw CortexBridgeError.notConnected }
        try handle.write(contentsOf: data)
    }

    func close() {
        try? handle?.close()
        handle = nil
    }
}

actor StdioCortexBridgeClient: CortexBridgeClient {
    private struct PendingRequest {
        let method: String
        let continuation: CheckedContinuation<JSONValue, Error>
        let timeout: Task<Void, Never>
    }

    private static let maximumPendingRequests = 64
    private static let maximumRetiredRequestIDs = 256
    private static let maximumBufferedOutputChunks = 32

    private let explicitConfiguration: BridgeLaunchConfiguration?
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder
    private var process: Process?
    private var writer: BoundedBridgeWriter?
    private var outputHandle: FileHandle?
    private var errorHandle: FileHandle?
    private var pending: [String: PendingRequest] = [:]
    private var retiredRequestIDs = Set<String>()
    private var retiredOrder: [String] = []
    private var readerTask: Task<Void, Never>?
    private var eventContinuation: AsyncStream<BridgeEvent>.Continuation?
    private var hello: BridgeHelloResult?
    private var connectTask: Task<BridgeHelloResult, Error>?
    private var generation = 0
    private var openSessions = Set<String>()

    init(configuration: BridgeLaunchConfiguration? = nil) {
        explicitConfiguration = configuration
        encoder = BridgeCoding.encoder()
        decoder = BridgeCoding.decoder()
    }

    func connect() async throws -> BridgeHelloResult {
        if let hello { return hello }
        if let connectTask { return try await connectTask.value }
        let task = Task { [weak self] () throws -> BridgeHelloResult in
            guard let self else { throw CortexBridgeError.notConnected }
            return try await self.performConnect()
        }
        connectTask = task
        do {
            let result = try await task.value
            connectTask = nil
            return result
        } catch {
            connectTask = nil
            throw error
        }
    }

    func openSpace(spaceHandle: String) async throws -> BridgeOpenSpaceResult {
        let value = try await send(
            method: BridgeMethod.openSpace,
            sessionToken: nil,
            params: .object(["spaceHandle": .string(spaceHandle)])
        )
        let result: BridgeOpenSpaceResult = try decode(value)
        guard result.spaceSession.range(of: #"^[A-Za-z0-9_-]{32,256}$"#, options: .regularExpression) != nil,
              !result.space.displayName.isEmpty,
              result.space.displayName.utf16.count <= 256
        else { throw CortexBridgeError.malformedMessage }
        openSessions.insert(result.spaceSession)
        return result
    }

    func closeSpace(sessionToken: String) async {
        guard openSessions.contains(sessionToken) else { return }
        defer { openSessions.remove(sessionToken) }
        _ = try? await scopedRequest(
            method: BridgeMethod.closeSpace,
            sessionToken: sessionToken,
            params: .object([:])
        )
    }

    func scopedRequest(method: String, sessionToken: String, params: JSONValue) async throws -> JSONValue {
        guard method != BridgeMethod.hello, method != BridgeMethod.openSpace,
              openSessions.contains(sessionToken)
        else { throw CortexBridgeError.notConnected }
        return try await send(method: method, sessionToken: sessionToken, params: params)
    }

    func events() -> AsyncStream<BridgeEvent> {
        let pair = AsyncStream<BridgeEvent>.makeStream(bufferingPolicy: .bufferingNewest(100))
        eventContinuation?.finish()
        eventContinuation = pair.continuation
        return pair.stream
    }

    func stop() async {
        connectTask?.cancel()
        connectTask = nil
        await teardown(with: CortexBridgeError.notConnected)
    }

    private func performConnect() async throws -> BridgeHelloResult {
        do {
            try startProcessIfNeeded()
            let value = try await send(
                method: BridgeMethod.hello,
                sessionToken: nil,
                params: .object(["supportedVersions": .array([.integer(1)])])
            )
            let decoded: BridgeHelloResult = try decode(value)
            guard decoded.protocol == BridgeProtocolContract.name,
                  decoded.protocolVersion == BridgeProtocolContract.version
            else { throw CortexBridgeError.incompatibleProtocol }
            let exactCapabilities = [
                "spaces.sessions", "system.summary", "activity.recent", "memories.read",
                "memories.versioned-write", "review.pending", "hygiene.preview",
                "hygiene.atomic-single-fact",
            ]
            guard decoded.capabilities == exactCapabilities,
                  decoded.limitations == ["live-processing-unavailable", "atomic-merge-unavailable"],
                  !decoded.spaces.isEmpty,
                  decoded.spaces.count <= 16
            else { throw CortexBridgeError.missingCapability }
            hello = decoded
            return decoded
        } catch {
            if process != nil { await teardown(with: error) }
            throw error
        }
    }

    private func send(method: String, sessionToken: String?, params: JSONValue) async throws -> JSONValue {
        try Task.checkCancellation()
        try Self.validateOutboundParameters(method: method, params: params)
        let unscoped = method == BridgeMethod.hello || method == BridgeMethod.openSpace
        guard unscoped == (sessionToken == nil), pending.count < Self.maximumPendingRequests,
              process?.isRunning == true, let writer
        else {
            if pending.count >= Self.maximumPendingRequests { throw CortexBridgeError.tooManyRequests }
            throw CortexBridgeError.notConnected
        }

        let requestID = UUID().uuidString.lowercased()
        let request = BridgeRequest(
            id: requestID,
            version: BridgeProtocolContract.version,
            method: method,
            spaceSession: sessionToken,
            params: params
        )
        var payload = try encoder.encode(request)
        payload.append(0x0A)
        guard payload.count <= BridgeLineFramer.maximumLineBytes else { throw CortexBridgeError.malformedMessage }
        let framedPayload = Data(payload)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let timeout = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(15))
                    await self?.timeoutRequest(requestID)
                }
                pending[requestID] = PendingRequest(method: method, continuation: continuation, timeout: timeout)
                Task { @Sendable [weak self, writer, framedPayload, requestID] in
                    do { try await writer.write(framedPayload) }
                    catch { await self?.failRequest(requestID, with: CortexBridgeError.notConnected) }
                }
            }
        } onCancel: { [weak self] in
            Task { await self?.cancelRequest(requestID) }
        }
    }

    private func startProcessIfNeeded() throws {
        guard process?.isRunning != true else { return }
        let configuration = try explicitConfiguration ?? BridgeLaunchConfiguration.bundled()
        let process = Process()
        let inputPipe = Pipe()
        let outputPipe = Pipe()
        let errorPipe = Pipe()
        process.executableURL = configuration.nodeURL
        process.arguments = configuration.arguments
        process.environment = configuration.environment
        process.standardInput = inputPipe
        process.standardOutput = outputPipe
        process.standardError = errorPipe
        do {
            try process.run()
        } catch {
            try? inputPipe.fileHandleForReading.close()
            try? inputPipe.fileHandleForWriting.close()
            try? outputPipe.fileHandleForReading.close()
            try? outputPipe.fileHandleForWriting.close()
            try? errorPipe.fileHandleForReading.close()
            try? errorPipe.fileHandleForWriting.close()
            throw CortexBridgeError.launchFailed
        }
        try? inputPipe.fileHandleForReading.close()
        try? outputPipe.fileHandleForWriting.close()
        try? errorPipe.fileHandleForWriting.close()

        generation += 1
        let processGeneration = generation
        self.process = process
        writer = BoundedBridgeWriter(handle: inputPipe.fileHandleForWriting)
        outputHandle = outputPipe.fileHandleForReading
        errorHandle = errorPipe.fileHandleForReading
        let output = outputPipe.fileHandleForReading
        let errors = errorPipe.fileHandleForReading

        // FileHandle.AsyncBytes currently performs a blocking read before it
        // suspends. Running that loop from this actor can seize the actor and
        // prevent the hello writer from ever running. Readability handlers do
        // no work until the kernel marks a pipe readable; an AsyncStream then
        // serializes chunks back onto the bridge actor for strict framing.
        let outputPair = AsyncStream<Data>.makeStream(
            bufferingPolicy: .bufferingOldest(Self.maximumBufferedOutputChunks)
        )
        output.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else {
                handle.readabilityHandler = nil
                outputPair.continuation.finish()
                return
            }
            switch outputPair.continuation.yield(data) {
            case .enqueued:
                break
            case .dropped:
                handle.readabilityHandler = nil
                outputPair.continuation.finish()
                Task { await self?.protocolViolation(generation: processGeneration) }
            case .terminated:
                handle.readabilityHandler = nil
            @unknown default:
                handle.readabilityHandler = nil
                outputPair.continuation.finish()
                Task { await self?.protocolViolation(generation: processGeneration) }
            }
        }
        errors.readabilityHandler = { handle in
            if handle.availableData.isEmpty { handle.readabilityHandler = nil }
        }

        readerTask = Task { [weak self, stream = outputPair.stream] in
            var framer = BridgeLineFramer()
            do {
                for await chunk in stream {
                    guard !Task.isCancelled else { return }
                    for byte in chunk {
                        if let line = try framer.append(byte) {
                            await self?.receive(data: line, generation: processGeneration)
                            guard !Task.isCancelled else { return }
                        }
                    }
                }
                guard !Task.isCancelled else { return }
                if framer.buffer.isEmpty {
                    await self?.readerEnded(generation: processGeneration)
                } else {
                    await self?.protocolViolation(generation: processGeneration)
                }
            } catch {
                guard !Task.isCancelled else { return }
                await self?.protocolViolation(generation: processGeneration)
            }
        }
        process.terminationHandler = { [weak self] terminated in
            let status = terminated.terminationStatus
            Task { await self?.processTerminated(status: status, generation: processGeneration) }
        }
    }

    static func validateOutboundParameters(method: String, params: JSONValue) throws {
        do {
            try params.validateProtocolBudget()
            guard case let .object(object) = params else { return }
            let carriesFactValue = method == BridgeMethod.correctMemory ||
                (method == BridgeMethod.hygienePropose && object["action"] == .string("correct"))
            if carriesFactValue, let factValue = object["value"] {
                try factValue.validateFactValueBudget()
            }
        } catch {
            throw CortexBridgeError.malformedMessage
        }
    }

    private func receive(data: Data, generation: Int) async {
        guard generation == self.generation else { return }
        if let response = try? decoder.decode(BridgeResponse.self, from: data) {
            guard response.version == BridgeProtocolContract.version else {
                await protocolViolation(generation: generation)
                return
            }
            guard let request = pending.removeValue(forKey: response.id) else {
                if retiredRequestIDs.remove(response.id) != nil { return }
                await protocolViolation(generation: generation)
                return
            }
            request.timeout.cancel()
            if let error = response.error {
                request.continuation.resume(throwing: CortexBridgeError.remote(code: error.code, retryable: error.retryable))
            } else if let result = response.result {
                do {
                    try BridgeResultValidator.validate(method: request.method, value: result)
                    request.continuation.resume(returning: result)
                } catch {
                    request.continuation.resume(throwing: CortexBridgeError.malformedMessage)
                    await protocolViolation(generation: generation)
                }
            }
            return
        }

        if let event = try? decoder.decode(BridgeEvent.self, from: data),
           event.version == BridgeProtocolContract.version
        {
            if event.event == "protocol.fatal" {
                await protocolViolation(generation: generation)
            } else if let token = event.spaceSession, openSessions.contains(token) {
                eventContinuation?.yield(event)
            }
            return
        }
        await protocolViolation(generation: generation)
    }

    private func timeoutRequest(_ requestID: String) {
        guard let request = pending.removeValue(forKey: requestID) else { return }
        retire(requestID)
        request.continuation.resume(throwing: CortexBridgeError.requestTimedOut)
    }

    private func cancelRequest(_ requestID: String) {
        guard let request = pending.removeValue(forKey: requestID) else { return }
        request.timeout.cancel()
        retire(requestID)
        request.continuation.resume(throwing: CancellationError())
    }

    private func failRequest(_ requestID: String, with error: Error) {
        guard let request = pending.removeValue(forKey: requestID) else { return }
        request.timeout.cancel()
        retire(requestID)
        request.continuation.resume(throwing: error)
    }

    private func retire(_ requestID: String) {
        retiredRequestIDs.insert(requestID)
        retiredOrder.append(requestID)
        if retiredOrder.count > Self.maximumRetiredRequestIDs {
            retiredRequestIDs.remove(retiredOrder.removeFirst())
        }
    }

    private func readerEnded(generation: Int) async {
        guard generation == self.generation else { return }
        await invalidateProcess(with: CortexBridgeError.processExited)
    }

    private func processTerminated(status _: Int32, generation: Int) async {
        guard generation == self.generation else { return }
        await invalidateProcess(with: CortexBridgeError.processExited)
    }

    private func protocolViolation(generation: Int) async {
        guard generation == self.generation else { return }
        await invalidateProcess(with: CortexBridgeError.malformedMessage)
    }

    private func invalidateProcess(with error: Error) async {
        await teardown(with: error)
    }

    private func teardown(with error: Error) async {
        generation += 1
        outputHandle?.readabilityHandler = nil
        errorHandle?.readabilityHandler = nil
        readerTask?.cancel()
        readerTask = nil
        eventContinuation?.finish()
        eventContinuation = nil
        let oldProcess = process
        let pid = oldProcess?.processIdentifier
        if oldProcess?.isRunning == true { oldProcess?.terminate() }
        process = nil
        let oldWriter = writer
        writer = nil
        if let oldWriter { await oldWriter.close() }
        try? outputHandle?.close()
        try? errorHandle?.close()
        outputHandle = nil
        errorHandle = nil
        hello = nil
        openSessions.removeAll()
        failPending(with: error, retire: true)

        if let oldProcess, let pid, pid > 0, oldProcess.isRunning {
            try? await Task.sleep(for: .milliseconds(400))
            if oldProcess.isRunning { _ = kill(pid, SIGKILL) }
        }
    }

    private func failPending(with error: Error, retire: Bool) {
        let requests = pending
        pending.removeAll()
        for (id, request) in requests {
            request.timeout.cancel()
            if retire { self.retire(id) }
            request.continuation.resume(throwing: error)
        }
    }

    private func decode<T: Decodable>(_ value: JSONValue) throws -> T {
        try decoder.decode(T.self, from: encoder.encode(value))
    }
}
