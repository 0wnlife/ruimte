import Foundation
import RuimtePulsar
import Testing

@testable import RuimteTransport

@MainActor struct ProjectScopeTests {
    private func scope(folder: String = "/workspaces/app", worktreeRoot: String? = "/home/dev/worktree/app")
        -> ProjectScope
    {
        var scope = ProjectScope()
        scope.hold(projectId: "inside", folder: folder, worktreeRoot: worktreeRoot)
        return scope
    }

    @Test func rootsAreTheFolderAndTheWorktreeRootTheMachineNamed() {
        #expect(
            ProjectScope.roots(folder: "/workspaces/app/", worktreeRoot: "/home/dev/worktree/app/")
                == ["/workspaces/app", "/home/dev/worktree/app"])
        // A machine from before it named the root keeps the old default beside the folder.
        #expect(
            ProjectScope.roots(folder: "/workspaces/app", worktreeRoot: nil)
                == ["/workspaces/app", "/workspaces/worktree/app"])
        #expect(ProjectScope.roots(folder: "/app", worktreeRoot: nil) == ["/app", "/worktree/app"])
    }

    @Test func aPathIsInsideOnlyAtAFolderBoundary() {
        let roots = ["/workspaces/app"]
        #expect(ProjectScope.isInside(roots, path: "/workspaces/app"))
        #expect(ProjectScope.isInside(roots, path: "/workspaces/app/src/main.ts"))
        #expect(!ProjectScope.isInside(roots, path: "/workspaces/application"))
        #expect(!ProjectScope.isInside(roots, path: "/workspaces"))
        #expect(ProjectScope.isInside(["/"], path: "/etc"))
    }

    @Test func fileAndGitRequestsUnderTheProjectNameIt() {
        let scope = scope()
        let read = scope.scoped(.fsRead, payload: .object(["path": .string("/workspaces/app/README.md")]))
        #expect(read["projectId"] == .string("inside"))
        let status = scope.scoped(.gitStatus, payload: .object(["cwd": .string("/home/dev/worktree/app/feature")]))
        #expect(status["projectId"] == .string("inside"))
        let archive = scope.scoped(.archiveList, payload: .object(["path": .string("/workspaces/app/a.zip")]))
        #expect(archive["projectId"] == .string("inside"))
        let repos = scope.scoped(.gitRepos, payload: .object(["folder": .string("/workspaces/app")]))
        #expect(repos["projectId"] == .string("inside"))
    }

    @Test func aFileResourceOfBytesReadNamesItInTheResource() {
        let payload = JSONValue.object([
            "resource": .object(["kind": .string("file"), "path": .string("/workspaces/app/logo.png")]),
            "offset": .number(0), "length": .number(10),
        ])
        let scoped = scope().scoped(.bytesRead, payload: payload)
        #expect(scoped["resource"]?["projectId"] == .string("inside"))
        #expect(scoped["projectId"] == nil)
        let attachment = JSONValue.object([
            "resource": .object([
                "kind": .string("attachment"), "chatId": .string("c"), "attachmentId": .string("a"),
            ]), "offset": .number(0), "length": .number(10),
        ])
        #expect(scope().scoped(.bytesRead, payload: attachment) == attachment)
    }

    @Test func pathsOfTheMachineAndOtherRequestsStayAsTheyAre() {
        let scope = scope()
        let machine = JSONValue.object(["path": .string("/Users/bas/notes.md")])
        #expect(scope.scoped(.fsRead, payload: machine) == machine)
        let chat = JSONValue.object([
            "chatId": .string("c"), "cursor": .string("epoch:1"), "path": .string("/workspaces/app"),
        ])
        #expect(scope.scoped(.chatHistory, payload: chat) == chat)
        // A request without a `projectId` in its payload schema is never given one.
        let piece = JSONValue.object(["uploadId": .string("u"), "offset": .number(0), "data": .string("")])
        #expect(scope.scoped(.fsWritePiece, payload: piece) == piece)
        let named = JSONValue.object(["path": .string("/workspaces/app/a"), "projectId": .string("other")])
        #expect(scope.scoped(.fsRead, payload: named) == named)
        let unheld = JSONValue.object(["path": .string("/workspaces/app")])
        #expect(ProjectScope().scoped(.fsRead, payload: unheld) == unheld)
    }

    @Test func aListOfFoldersGoesInsideOnlyWhenEveryOneIsThere() {
        let scope = scope()
        let folders = JSONValue.array([.string("/workspaces/app"), .string("/home/dev/worktree/app/x")])
        let inside = scope.scoped(.gitIdentity, payload: .object(["paths": folders]))
        #expect(inside["projectId"] == .string("inside"))
        let mixed = JSONValue.object(["paths": .array([.string("/workspaces/app"), .string("/Users/bas/site")])])
        #expect(scope.scoped(.gitIdentity, payload: mixed) == mixed)
        // Elsewhere `paths` are relative to the `cwd`, which alone places the request.
        let stage = scope.scoped(
            .gitStage,
            payload: .object(["cwd": .string("/Users/bas/site"), "paths": .array([.string("/workspaces/app")])]))
        #expect(stage["projectId"] == nil)
    }

    @Test func theProjectOpenedLastOwnsAPathTwoHold() {
        var scope = ProjectScope()
        scope.hold(projectId: "first", folder: "/workspaces/app", worktreeRoot: nil)
        scope.hold(projectId: "second", folder: "/workspaces/app", worktreeRoot: nil)
        let payload = JSONValue.object(["path": .string("/workspaces/app/a")])
        #expect(scope.scoped(.fsRead, payload: payload)["projectId"] == .string("second"))
        scope.release(projectId: "second")
        #expect(scope.scoped(.fsRead, payload: payload)["projectId"] == .string("first"))
        scope.release(projectId: "first")
        #expect(scope.scoped(.fsRead, payload: payload) == payload)
    }

    @Test func theClientNamesTheProjectOnlyToAMachineThatAnswersEnvironmentBrowse() async throws {
        let clock = FakeScheduler()
        var sent: [JSONValue] = []
        let client = MachineClient(
            send: { sent.append(try JSONValue.decode(Data($0.utf8))) }, scheduler: clock, connected: true)
        client.holdInside(projectId: "inside", folder: "/workspaces/app", worktreeRoot: nil)
        let path = JSONValue.object(["path": .string("/workspaces/app/README.md")])

        let older = Task { try await client.request(.fsRead, payload: path) }
        while sent.isEmpty { await Task.yield() }
        #expect(sent[0]["payload"] == path)

        client.setFeatures([WireRequest.environmentBrowse.rawValue])
        let newer = Task { try await client.request(.fsRead, payload: path) }
        while sent.count < 2 { await Task.yield() }
        #expect(sent[1]["payload"]?["projectId"] == .string("inside"))

        let bytes = Task {
            try await client.readBytes(
                .object([
                    "resource": .object(["kind": .string("file"), "path": .string("/workspaces/app/logo.png")]),
                    "offset": .number(0), "length": .number(10),
                ]))
        }
        while sent.count < 3 { await Task.yield() }
        #expect(sent[2]["payload"]?["resource"]?["projectId"] == .string("inside"))

        client.releaseInside(projectId: "inside")
        let released = Task { try await client.request(.fsRead, payload: path) }
        while sent.count < 4 { await Task.yield() }
        #expect(sent[3]["payload"] == path)

        client.disconnected()
        for task in [older, newer, released] { _ = try? await task.value }
        _ = try? await bytes.value
    }
}
