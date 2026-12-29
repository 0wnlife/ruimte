import Foundation
import RuimtePulsar
import Testing

@testable import RuimteTransport

@MainActor struct ProjectScopeTests {
    private func scope(folder: String = "/workspaces/app", worktreeRoot: String? = "/home/dev/worktree/app")
        -> ProjectScope
    {
        ProjectScope(
            projectId: "inside", place: .inside(roots: ProjectScope.roots(folder: folder, worktreeRoot: worktreeRoot)))
    }

    private func summary(_ id: String, folder: String, inside: Bool) -> ProjectSummary {
        ProjectSummary(
            projectId: id, name: id, color: "#155dfc", folder: folder, lastOpenedAt: 1, available: true,
            icon: .initial(ProjectInitialIcon(value: "A")), nameSource: .chosen,
            location: inside ? ProjectSummaryLocation(environment: "docker", instance: "dev", title: "dev") : nil)
    }

    private let file = JSONValue.object(["path": .string("/workspaces/app/README.md")])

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
        let read = scope.naming(.fsRead, payload: .object(["path": .string("/workspaces/app/README.md")]))
        #expect(read?["projectId"] == .string("inside"))
        let status = scope.naming(.gitStatus, payload: .object(["cwd": .string("/home/dev/worktree/app/feature")]))
        #expect(status?["projectId"] == .string("inside"))
        let archive = scope.naming(.archiveList, payload: .object(["path": .string("/workspaces/app/a.zip")]))
        #expect(archive?["projectId"] == .string("inside"))
        let repos = scope.naming(.gitRepos, payload: .object(["folder": .string("/workspaces/app")]))
        #expect(repos?["projectId"] == .string("inside"))
    }

    @Test func aFileResourceOfBytesReadNamesItInTheResource() {
        let payload = JSONValue.object([
            "resource": .object(["kind": .string("file"), "path": .string("/workspaces/app/logo.png")]),
            "offset": .number(0), "length": .number(10),
        ])
        let scoped = scope().naming(.bytesRead, payload: payload)
        #expect(scoped?["resource"]?["projectId"] == .string("inside"))
        #expect(scoped?["projectId"] == nil)
        let attachment = JSONValue.object([
            "resource": .object([
                "kind": .string("attachment"), "chatId": .string("c"), "attachmentId": .string("a"),
            ]), "offset": .number(0), "length": .number(10),
        ])
        #expect(scope().naming(.bytesRead, payload: attachment) == nil)
    }

    @Test func pathsOfTheMachineAndOtherRequestsStayAsTheyAre() {
        let scope = scope()
        let machine = JSONValue.object(["path": .string("/Users/bas/notes.md")])
        #expect(scope.naming(.fsRead, payload: machine) == nil)
        let chat = JSONValue.object([
            "chatId": .string("c"), "cursor": .string("epoch:1"), "path": .string("/workspaces/app"),
        ])
        #expect(scope.naming(.chatHistory, payload: chat) == nil)
        // A request without a `projectId` in its payload schema is never given one.
        let piece = JSONValue.object(["uploadId": .string("u"), "offset": .number(0), "data": .string("")])
        #expect(scope.naming(.fsWritePiece, payload: piece) == nil)
        let named = JSONValue.object(["path": .string("/workspaces/app/a"), "projectId": .string("other")])
        #expect(scope.naming(.fsRead, payload: named) == nil)
    }

    @Test func aListOfFoldersGoesInsideOnlyWhenEveryOneIsThere() {
        let scope = scope()
        let folders = JSONValue.array([.string("/workspaces/app"), .string("/home/dev/worktree/app/x")])
        let inside = scope.naming(.gitIdentity, payload: .object(["paths": folders]))
        #expect(inside?["projectId"] == .string("inside"))
        let mixed = JSONValue.object(["paths": .array([.string("/workspaces/app"), .string("/Users/bas/site")])])
        #expect(scope.naming(.gitIdentity, payload: mixed) == nil)
        // Elsewhere `paths` are relative to the `cwd`, which alone places the request.
        let stage = scope.naming(
            .gitStage,
            payload: .object(["cwd": .string("/Users/bas/site"), "paths": .array([.string("/workspaces/app")])]))
        #expect(stage == nil)
    }

    @Test func theAgentsAtWorkInFoldersInsideAreAskedThere() {
        let folders = JSONValue.object(["paths": .array([.string("/workspaces/app")])])
        #expect(scope().naming(.gitWorkingAgents, payload: folders)?["projectId"] == .string("inside"))
    }

    @Test func aProjectNamesItselfUntilTheMachineSaidWhereItLives() {
        #expect(
            ProjectScope(projectId: "app").naming(.fsRead, payload: file)?["projectId"] == .string("app"))
        #expect(
            ProjectScope(summary("app", folder: "/workspaces/app", inside: true)).naming(.fsRead, payload: file)?[
                "projectId"] == .string("app"))
        #expect(
            ProjectScope(summary("app", folder: "/workspaces/app", inside: false)).naming(.fsRead, payload: file)
                == nil)
    }

    @Test func twoProjectsAtOnePathAndTheMachineEachAskTheirOwnFile() async throws {
        let wire = ScopeWire()
        let first = ProjectClient(client: wire.client, projectId: "first") {}
        let second = ProjectClient(client: wire.client, projectId: "second") {}
        first.place(summary("first", folder: "/workspaces/app", inside: true))
        second.place(summary("second", folder: "/workspaces/app", inside: true))

        for client in [first, second, wire.client] as [any MachineRequesting] {
            _ = try? await client.request(.fsRead, payload: file)
        }

        #expect(wire.projects == [.string("first"), .string("second"), nil])
        #expect(first.machineClient === second.machineClient)
    }

    @Test func aRequestInsideWaitsUntilTheProjectIsOpen() async throws {
        let wire = ScopeWire()
        var opened = 0
        let client = ProjectClient(client: wire.client, projectId: "app") {
            #expect(wire.sent.isEmpty)
            opened += 1
        }
        _ = try? await client.request(.fsRead, payload: file)
        #expect(opened == 1)
        #expect(wire.projects == [.string("app")])

        // Opening it said it lives on the machine, whose files need no open.
        client.place(summary("app", folder: "/workspaces/app", inside: false))
        _ = try? await client.request(.fsRead, payload: file)
        #expect(opened == 1)
        #expect(wire.projects == [.string("app"), nil])
    }

    @Test func aRequestInsideFailsWithTheReasonTheProjectDidNotOpen() async {
        let wire = ScopeWire()
        let refused = MachineClientError.server(code: "environment-not-ready", message: "The box is stopped")
        let client = ProjectClient(client: wire.client, projectId: "app") { throw refused }
        await #expect(throws: refused) { try await client.request(.fsRead, payload: self.file) }
        #expect(wire.sent.isEmpty)
    }

    @Test func aWatchInsideAndOneOfTheSamePathOnTheMachineEndApart() async throws {
        let wire = ScopeWire()
        let client = ProjectClient(client: wire.client, projectId: "app") {}
        client.place(summary("app", folder: "/workspaces/app", inside: true))
        let folder = JSONValue.object(["path": .string("/workspaces/app")])
        let inside = client.acquireSubscription(
            start: .fsWatch, stop: .fsUnwatch, payload: folder, stopPayload: folder)
        let machine = wire.client.acquireSubscription(
            start: .fsWatch, stop: .fsUnwatch, payload: folder, stopPayload: folder)

        await inside.release()

        #expect(wire.sent.first?["type"] == .string(WireRequest.fsUnwatch.rawValue))
        #expect(wire.projects.first == .string("app"))
        await machine.release()
    }

    @Test func aMachineFromBeforeEnvironmentsGetsThePayloadAsItWasGiven() async throws {
        let wire = ScopeWire(features: [])
        let client = ProjectClient(client: wire.client, projectId: "app") { Issue.record("Nothing has to be opened") }
        _ = try? await client.request(.fsRead, payload: file)
        #expect(wire.sent.map { $0["payload"] } == [file])
    }

    @Test func aFileReadInPiecesNamesTheProjectInItsResource() async throws {
        let wire = ScopeWire()
        let client = ProjectClient(client: wire.client, projectId: "app") {}
        _ = try? await client.readBytes(
            .object([
                "resource": .object(["kind": .string("file"), "path": .string("/workspaces/app/logo.png")]),
                "offset": .number(0), "length": .number(10),
            ]))
        #expect(wire.sent.first?["payload"]?["resource"]?["projectId"] == .string("app"))
    }
}

/// A machine that refuses whatever it is asked, for what a client sends it.
@MainActor private final class ScopeWire {
    private(set) var sent: [JSONValue] = []
    lazy var client = MachineClient(send: { [weak self] text in try self?.receive(text) }, connected: true)
    var projects: [JSONValue?] { sent.map { $0["payload"]?["projectId"] } }

    init(features: [WireRequest] = [.environmentBrowse]) { client.setFeatures(features.map(\.rawValue)) }

    private func receive(_ text: String) throws {
        let frame = try JSONValue.decode(Data(text.utf8))
        sent.append(frame)
        client.receive(
            .object([
                "id": frame["id"] ?? .null, "ok": .bool(false),
                "error": .object(["code": .string("refused"), "message": .string("Refused")]),
            ]))
    }
}
