import Foundation
import RuimtePulsar

/// The projects living inside an environment that this app holds open on one machine, and the `projectId` their file
/// requests carry. Such a project names its files by paths inside, which can equal paths on the machine, so every
/// file, byte, archive and git request whose path lies in the folders it owns there names it, and the machine answers
/// it there, never from its own disk. This is decided once for every request a client sends, as the desktop's
/// `project-scope.ts` does, rather than at each place that asks about a file. A path inside is POSIX on every machine,
/// a Windows one too, so the roots are matched by `/` and case, never folded as a Windows path is.
public struct ProjectScope: Sendable, Equatable {
    public struct Inside: Sendable, Equatable {
        public let projectId: String
        public let roots: [String]
    }

    /// The fields a file or git request names its place by.
    static let pathFields = ["path", "cwd", "folder", "repo"]
    /// Requests that name absolute folders in a `paths` list; elsewhere `paths` are relative to a `cwd`.
    static let listedPaths: Set<WireRequest> = [.gitIdentity]

    /// Most recently held last, so a path two held projects both own goes with the one opened last.
    public private(set) var held: [Inside] = []

    public init() {}

    public mutating func hold(projectId: String, folder: String, worktreeRoot: String?) {
        release(projectId: projectId)
        held.append(Inside(projectId: projectId, roots: Self.roots(folder: folder, worktreeRoot: worktreeRoot)))
    }

    public mutating func release(projectId: String) {
        held.removeAll { $0.projectId == projectId }
    }

    /// The folders a project inside owns there: its own folder and the root its worktrees go under, as the machine
    /// jails its file guest to them. Only a machine from before it named that root is taken at its old default,
    /// `<parent>/worktree/<name>`.
    public static func roots(folder: String, worktreeRoot: String?) -> [String] {
        let trimmed = trimmingSlashes(folder)
        if let worktreeRoot { return [trimmed, trimmingSlashes(worktreeRoot)] }
        guard let cut = trimmed.lastIndex(of: "/") else { return [trimmed, "/worktree/\(trimmed)"] }
        let parent = cut == trimmed.startIndex ? "" : String(trimmed[..<cut])
        return [trimmed, "\(parent)/worktree/\(trimmed[trimmed.index(after: cut)...])"]
    }

    /// Whether a POSIX path is one of those folders or lies in one.
    public static func isInside(_ roots: [String], path: String) -> Bool {
        roots.contains { root in path == root || path.hasPrefix(root == "/" ? "/" : root + "/") }
    }

    /// The payload as it goes to the machine, with the project's id for a path inside. A machine project, and every
    /// request that names no path of a held project inside, keeps exactly the payload it was given.
    public func scoped(_ type: WireRequest, payload: JSONValue) -> JSONValue {
        let name = type.rawValue
        guard !held.isEmpty,
            name.hasPrefix("fs.") || name.hasPrefix("git.") || name.hasPrefix("archive.") || type == .bytesRead,
            case .object(var fields) = payload
        else { return payload }
        if type == .bytesRead {
            guard case .object(var resource)? = fields["resource"], resource["kind"] == .string("file"),
                let path = resource["path"]?.stringValue, resource["projectId"] == nil,
                let inside = owner(of: [path])
            else { return payload }
            resource["projectId"] = .string(inside.projectId)
            fields["resource"] = .object(resource)
            return .object(fields)
        }
        let named = Self.pathFields.compactMap { fields[$0]?.stringValue }
        let listed =
            Self.listedPaths.contains(type) ? (fields["paths"]?.arrayValue ?? []).compactMap(\.stringValue) : []
        let paths = named + listed
        guard fields["projectId"] == nil, Self.takesProjectId(type), let inside = owner(of: paths) else {
            return payload
        }
        // One request runs in one place, so a list that also names folders of the machine stays on the machine.
        if Self.listedPaths.contains(type), !paths.allSatisfy({ Self.isInside(inside.roots, path: $0) }) {
            return payload
        }
        fields["projectId"] = .string(inside.projectId)
        return .object(fields)
    }

    private func owner(of paths: [String]) -> Inside? {
        held.last(where: { inside in paths.contains { Self.isInside(inside.roots, path: $0) } })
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
