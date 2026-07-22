import Darwin
import Foundation
import Observation

@MainActor
@Observable
final class LocalInstallationCatalog {
    private(set) var installations: [LocalInstallation] = []
    private let stateDirectory: URL

    init(stateDirectory: URL = LocalInstallationCatalog.defaultStateDirectory) {
        self.stateDirectory = stateDirectory
        refresh()
    }

    func refresh() {
        installations = LocalInstallationDiscovery.discover(in: stateDirectory)
    }

    func installation(id: String) -> LocalInstallation? {
        installations.first(where: { $0.id == id })
    }

    static var defaultStateDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appending(path: ".memory-cortex", directoryHint: .isDirectory)
    }
}

enum LocalInstallationDiscovery {
    private static let maximumConfigBytes = 128 * 1_024
    private static let suffix = ".local.json"
    private static let expectedKeys: Set<String> = [
        "clients", "createdAt", "dataRoot", "embedding", "extraction", "folders",
        "format", "installId", "profile", "spaces", "transcriptRoots", "version",
    ]
    private static let requiredKeys: Set<String> = [
        "clients", "createdAt", "dataRoot", "folders", "format", "installId",
        "profile", "spaces", "transcriptRoots", "version",
    ]

    static func discover(in stateDirectory: URL) -> [LocalInstallation] {
        guard stateDirectory.isFileURL, stateDirectory.path.hasPrefix("/") else { return [] }
        let directoryPath = stateDirectory.standardizedFileURL.path
        let directoryDescriptor = Darwin.open(
            directoryPath,
            O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
        )
        guard directoryDescriptor >= 0 else { return [] }
        defer { Darwin.close(directoryDescriptor) }

        guard privateDirectory(directoryDescriptor, path: directoryPath) else { return [] }
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directoryPath) else { return [] }

        let candidates = names.compactMap { name -> Candidate? in
            guard name.hasSuffix(suffix), name.count > suffix.count else { return nil }
            let installID = String(name.dropLast(suffix.count))
            guard LocalInstallation.isValidID(installID), name == installID + suffix else { return nil }
            guard let data = readPrivateConfig(named: name, from: directoryDescriptor) else { return nil }
            return parse(data: data, expectedInstallID: installID)
        }

        guard privateDirectory(directoryDescriptor, path: directoryPath) else { return [] }
        let conflicted = conflictingCandidateIndexes(candidates)
        return candidates.enumerated().compactMap { index, candidate in
            conflicted.contains(index) ? nil : candidate.installation
        }.sorted {
            let titleOrder = $0.title.localizedCaseInsensitiveCompare($1.title)
            return titleOrder == .orderedSame ? $0.id < $1.id : titleOrder == .orderedAscending
        }
    }

    private struct Candidate {
        let installation: LocalInstallation
        let dataRoot: ValidatedDataRoot
    }

    private struct ValidatedDataRoot {
        let canonicalPath: String
        let device: dev_t
        let inode: ino_t
    }

    private static func conflictingCandidateIndexes(_ candidates: [Candidate]) -> Set<Int> {
        var conflicted: Set<Int> = []
        guard candidates.count > 1 else { return conflicted }

        for left in candidates.indices {
            for right in candidates.index(after: left)..<candidates.endIndex {
                let first = candidates[left].dataRoot
                let second = candidates[right].dataRoot
                if rootsOverlap(first, second) {
                    conflicted.insert(left)
                    conflicted.insert(right)
                }
            }
        }
        return conflicted
    }

    private static func rootsOverlap(_ first: ValidatedDataRoot, _ second: ValidatedDataRoot) -> Bool {
        if first.device == second.device, first.inode == second.inode { return true }
        let firstComponents = URL(fileURLWithPath: first.canonicalPath).pathComponents
        let secondComponents = URL(fileURLWithPath: second.canonicalPath).pathComponents
        return components(firstComponents, arePrefixOf: secondComponents) ||
            components(secondComponents, arePrefixOf: firstComponents)
    }

    private static func components(_ prefix: [String], arePrefixOf value: [String]) -> Bool {
        guard prefix.count <= value.count else { return false }
        return zip(prefix, value).allSatisfy(==)
    }

    private static func privateDirectory(_ descriptor: Int32, path: String) -> Bool {
        var opened = stat()
        var current = stat()
        guard Darwin.fstat(descriptor, &opened) == 0,
              Darwin.lstat(path, &current) == 0,
              opened.st_mode & S_IFMT == S_IFDIR,
              current.st_mode & S_IFMT == S_IFDIR,
              opened.st_dev == current.st_dev,
              opened.st_ino == current.st_ino,
              opened.st_uid == getuid(),
              opened.st_mode & 0o777 == 0o700
        else { return false }
        return true
    }

    private static func readPrivateConfig(named name: String, from directoryDescriptor: Int32) -> Data? {
        let descriptor = name.withCString {
            Darwin.openat(directoryDescriptor, $0, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        }
        guard descriptor >= 0 else { return nil }
        defer { Darwin.close(descriptor) }

        var metadata = stat()
        guard Darwin.fstat(descriptor, &metadata) == 0,
              metadata.st_mode & S_IFMT == S_IFREG,
              metadata.st_uid == getuid(),
              metadata.st_nlink == 1,
              metadata.st_mode & 0o777 == 0o600,
              metadata.st_size >= 2,
              metadata.st_size <= maximumConfigBytes
        else { return nil }

        let expectedCount = Int(metadata.st_size)
        var bytes = [UInt8](repeating: 0, count: expectedCount)
        var offset = 0
        while offset < expectedCount {
            let count = bytes.withUnsafeMutableBytes { buffer -> Int in
                guard let baseAddress = buffer.baseAddress else { return -1 }
                return Darwin.read(descriptor, baseAddress.advanced(by: offset), expectedCount - offset)
            }
            guard count > 0 else { return nil }
            offset += count
        }
        var extra: UInt8 = 0
        guard Darwin.read(descriptor, &extra, 1) == 0 else { return nil }
        return Data(bytes)
    }

    private static func parse(data: Data, expectedInstallID: String) -> Candidate? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              requiredKeys.isSubset(of: Set(root.keys)),
              Set(root.keys).isSubset(of: expectedKeys),
              let decoded = try? JSONDecoder().decode(LocalConfigSummary.self, from: data),
              decoded.format == "memory-cortex/local-runtime-config",
              decoded.version == 1,
              decoded.installId == expectedInstallID,
              LocalInstallation.isValidID(decoded.installId),
              decoded.dataRoot.hasPrefix("/"),
              !decoded.dataRoot.contains("\0"),
              !decoded.dataRoot.contains("\n"),
              !decoded.dataRoot.contains("\r"),
              decoded.createdAt.count <= 64,
              decoded.createdAt.range(
                  of: #"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$"#,
                  options: .regularExpression
              ) != nil,
              (1...32).contains(decoded.spaces.count),
              decoded.clients.count >= 1,
              decoded.clients.count <= 3,
              Set(decoded.clients).count == decoded.clients.count,
              decoded.clients.allSatisfy({ ["claude-code", "codex", "generic-mcp"].contains($0) }),
              decoded.transcriptRoots.count <= 16,
              decoded.transcriptRoots.allSatisfy({
                  $0.hasPrefix("/") && !$0.contains("\0") && !$0.contains("\n") && !$0.contains("\r")
              }),
              let folders = root["folders"] as? [Any],
              folders.count <= 64,
              let profile = LocalInstallation.Profile(rawValue: decoded.profile),
              providersMatch(profile: profile, embedding: decoded.embedding?.provider, extraction: decoded.extraction?.provider)
        else { return nil }

        let keys = decoded.spaces.map(\.key)
        let identifiers = decoded.spaces.map(\.spaceId)
        guard Set(keys).count == keys.count,
              Set(identifiers).count == identifiers.count,
              decoded.spaces.allSatisfy({ space in
                  LocalInstallation.isValidID(space.key) &&
                      (1...128).contains(space.displayName.count) &&
                      space.displayName == space.displayName.trimmingCharacters(in: .whitespacesAndNewlines) &&
                      !space.displayName.contains("\0") &&
                      (1...512).contains(space.spaceId.count) &&
                      space.spaceId == space.spaceId.trimmingCharacters(in: .whitespacesAndNewlines) &&
                      !space.spaceId.contains("\0")
              }),
              let dataRoot = validatedDataRoot(at: decoded.dataRoot)
        else { return nil }

        return Candidate(
            installation: LocalInstallation(
                id: decoded.installId,
                profile: profile,
                spaceNames: decoded.spaces.map(\.displayName)
            ),
            dataRoot: dataRoot
        )
    }

    private static func validatedDataRoot(at configuredPath: String) -> ValidatedDataRoot? {
        let path = URL(fileURLWithPath: configuredPath, isDirectory: true)
            .standardizedFileURL.path
        let descriptor = Darwin.open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard descriptor >= 0 else { return nil }
        defer { Darwin.close(descriptor) }

        var opened = stat()
        var named = stat()
        guard Darwin.fstat(descriptor, &opened) == 0,
              Darwin.lstat(path, &named) == 0,
              privateOwnedDirectory(opened),
              named.st_mode & S_IFMT == S_IFDIR,
              opened.st_dev == named.st_dev,
              opened.st_ino == named.st_ino,
              let canonicalPath = descriptorPath(descriptor),
              installedLedgerExists(in: descriptor)
        else { return nil }

        var canonical = stat()
        var stable = stat()
        guard Darwin.lstat(canonicalPath, &canonical) == 0,
              Darwin.fstat(descriptor, &stable) == 0,
              canonical.st_mode & S_IFMT == S_IFDIR,
              canonical.st_dev == opened.st_dev,
              canonical.st_ino == opened.st_ino,
              stable.st_dev == opened.st_dev,
              stable.st_ino == opened.st_ino,
              privateOwnedDirectory(stable)
        else { return nil }

        return ValidatedDataRoot(
            canonicalPath: URL(fileURLWithPath: canonicalPath, isDirectory: true)
                .standardizedFileURL.path,
            device: stable.st_dev,
            inode: stable.st_ino
        )
    }

    private static func privateOwnedDirectory(_ metadata: stat) -> Bool {
        metadata.st_mode & S_IFMT == S_IFDIR &&
            metadata.st_uid == getuid() &&
            metadata.st_mode & 0o777 == 0o700
    }

    private static func descriptorPath(_ descriptor: Int32) -> String? {
        var information = vnode_fdinfowithpath()
        let expectedSize = MemoryLayout<vnode_fdinfowithpath>.size
        let result = withUnsafeMutablePointer(to: &information) { pointer in
            proc_pidfdinfo(
                getpid(),
                descriptor,
                PROC_PIDFDVNODEPATHINFO,
                pointer,
                Int32(expectedSize)
            )
        }
        guard result == Int32(expectedSize) else { return nil }
        return withUnsafeBytes(of: information.pvip.vip_path) { raw -> String? in
            let bytes = raw.bindMemory(to: UInt8.self)
            guard let terminator = bytes.firstIndex(of: 0), terminator > 0 else { return nil }
            let path = String(decoding: bytes[..<terminator], as: UTF8.self)
            return path.hasPrefix("/") ? path : nil
        }
    }

    private static func installedLedgerExists(in directoryDescriptor: Int32) -> Bool {
        let descriptor = "cortex.sqlite".withCString {
            Darwin.openat(directoryDescriptor, $0, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        }
        guard descriptor >= 0 else { return false }
        defer { Darwin.close(descriptor) }

        var metadata = stat()
        return Darwin.fstat(descriptor, &metadata) == 0 &&
            metadata.st_mode & S_IFMT == S_IFREG &&
            metadata.st_uid == getuid() &&
            metadata.st_nlink == 1 &&
            metadata.st_mode & 0o777 == 0o600
    }

    private static func providersMatch(
        profile: LocalInstallation.Profile,
        embedding: String?,
        extraction: String?
    ) -> Bool {
        switch profile {
        case .exactOnly: embedding == nil && extraction == nil
        case .codexHybrid: embedding == "ollama" && extraction == "codex-cli"
        case .ollamaLocal: embedding == "ollama" && extraction == "ollama"
        case .openAICompatible: embedding == "openai-compatible" && extraction == "openai-compatible"
        }
    }

    private struct LocalConfigSummary: Decodable {
        struct Space: Decodable {
            let key: String
            let displayName: String
            let spaceId: String
        }

        struct Provider: Decodable { let provider: String }

        let format: String
        let version: Int
        let installId: String
        let profile: String
        let dataRoot: String
        let createdAt: String
        let spaces: [Space]
        let clients: [String]
        let embedding: Provider?
        let extraction: Provider?
        let transcriptRoots: [String]
    }
}
