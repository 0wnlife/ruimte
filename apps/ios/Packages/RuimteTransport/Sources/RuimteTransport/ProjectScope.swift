import Foundation
import RuimtePulsar

/// Where one project lives, and with that which of its requests carry its `projectId`. A project inside an environment
/// names its files by paths inside, which can equal paths on the machine, so every file, byte, archive and git request
/// whose path lies in the folders it owns there names it, and the machine answers it there, never from its own disk.
/// This is decided once for every request a project's client sends, as the desktop's `project-scope.ts` does, rather
/// than at each place that asks about a file. A path inside is POSIX on every machine, a Windows one too, so the roots
/// are matched by `/` and case, never folded as a Windows path is.
public struct ProjectScope: Sendable, Equatable {
    public enum Place: Sendable, Equatable {
        /// The machine has not said yet. Every request that names a path names the project, and the machine, which
        /// knows where it lives, answers it in the right place.
        case unknown
        case machine
        case inside(roots: [String])
    }

    /// The fields a file or git request names its place by.
    static let pathFields = ["path", "cwd", "folder", "repo"]
    /// Requests that name absolute folders in a `paths` list; elsewhere `paths` are relative to a `cwd`.
    static let listedPaths: Set<WireRequest> = [.gitIdentity, .gitWorkingAgents]

    public let projectId: String
    public let place: Place

    public init(projectId: String, place: Place = .unknown) {
        self.projectId = projectId
        self.place = place
    }

    /// Where the project's row says it lives.
    public init(_ summary: ProjectSummary) {
        projectId = summary.projectId
        place =
            summary.location.map {
                Place.inside(roots: Self.roots(folder: summary.folder, worktreeRoot: $0.worktreeRoot))
            } ?? .machine
    }

    /// The folders a project inside owns there: its own folder and the root its worktrees go under, as the machine
    /// jails its file guest to them. Only a machine from before it named that root is taken at its old default,
    /// `<parent>/worktree/<name>`.
    static func roots(folder: String, worktreeRoot: String?) -> [String] {
        let trimmed = trimmingSlashes(folder)
        if let worktreeRoot { return [trimmed, trimmingSlashes(worktreeRoot)] }
        guard let cut = trimmed.lastIndex(of: "/") else { return [trimmed, "/worktree/\(trimmed)"] }
        let parent = cut == trimmed.startIndex ? "" : String(trimmed[..<cut])
        return [trimmed, "\(parent)/worktree/\(trimmed[trimmed.index(after: cut)...])"]
    }

    /// Whether a POSIX path is one of those folders or lies in one.
    static func isInside(_ roots: [String], path: String) -> Bool {
        roots.contains { root in path == root || path.hasPrefix(root == "/" ? "/" : root + "/") }
    }

    /// The payload with the project's id; nil for a request that goes to the machine exactly as it was given.
    public func naming(_ type: WireRequest, payload: JSONValue) -> JSONValue? {
        let name = type.rawValue
        guard name.hasPrefix("fs.") || name.hasPrefix("git.") || name.hasPrefix("archive.") || type == .bytesRead,
            case .object(var fields) = payload
        else { return nil }
        if type == .bytesRead {
            guard case .object(var resource)? = fields["resource"], resource["kind"] == .string("file"),
                let path = resource["path"]?.stringValue, resource["projectId"] == nil, owns(path)
            else { return nil }
            resource["projectId"] = .string(projectId)
            fields["resource"] = .object(resource)
            return .object(fields)
        }
        guard fields["projectId"] == nil, Self.takesProjectId(type) else { return nil }
        let named = Self.pathFields.compactMap { fields[$0]?.stringValue }
        let listed =
            Self.listedPaths.contains(type) ? (fields["paths"]?.arrayValue ?? []).compactMap(\.stringValue) : []
        // One request runs in one place, so a list that also names folders of the machine stays on the machine.
        guard (named + listed).contains(where: owns), listed.allSatisfy(owns) else { return nil }
        fields["projectId"] = .string(projectId)
        return .object(fields)
    }

    private func owns(_ path: String) -> Bool {
        switch place {
        case .unknown: true
        case .machine: false
        case .inside(let roots): Self.isInside(roots, path: path)
        }
    }

    private static func takesProjectId(_ type: WireRequest) -> Bool {
        WireSchema.schema("request.\(type.rawValue).payload")?["properties"]?["projectId"] != nil
    }

    private static func trimmingSlashes(_ folder: String) -> String {
        guard folder.count > 1 else { return folder }
        var trimmed = Substring(folder)
        while trimmed.count > 1, trimmed.hasSuffix("/") { trimmed = trimmed.dropLast() }
        return String(trimmed)
    }
}
