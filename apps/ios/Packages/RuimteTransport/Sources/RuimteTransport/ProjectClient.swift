import Foundation
import RuimtePulsar

/// A machine's client as one project of it uses it: a file, byte, archive or git request of a project inside an
/// environment names that project (`ProjectScope`), so two projects at the same path never answer for each other. The
/// machine's own pages use the `MachineClient` itself, which names none. Everything shared by the link stays the
/// machine's: its events, its attachments and its count of who watches what.
@MainActor public final class ProjectClient: MachineRequesting, MachineFeatures {
    public private(set) var scope: ProjectScope
    private let client: MachineClient
    private let open: @MainActor () async throws -> Void

    /// `open` opens the project on a link where it was not opened yet, and does nothing for one this app does not hold,
    /// whose request the machine then refuses.
    public init(client: MachineClient, projectId: String, open: @escaping @MainActor () async throws -> Void) {
        self.client = client
        self.open = open
        scope = ProjectScope(projectId: projectId)
    }

    public var machineClient: any MachineRequesting { client }

    /// Takes where the project lives from its row in a list or from what opening it answered.
    public func place(_ summary: ProjectSummary) {
        guard summary.projectId == scope.projectId else { return }
        scope = ProjectScope(summary)
    }

    /// A project inside answers only a client that has it open.
    func opened() async throws { try await open() }

    public func answers(_ type: WireRequest) -> Bool { client.answers(type) }

    public func request(_ type: WireRequest, payload: JSONValue) async throws -> JSONValue {
        try await client.request(type, payload: payload, onResult: nil, for: self)
    }

    public func request(
        _ type: WireRequest, payload: JSONValue, onResult: @escaping @MainActor @Sendable (JSONValue) -> Void
    ) async throws -> JSONValue {
        try await client.request(type, payload: payload, onResult: onResult, for: self)
    }

    public func readBytes(_ payload: JSONValue) async throws -> BytesPiece {
        try await client.readBytes(payload, for: self)
    }

    public func acquireSubscription(start: WireRequest, stop: WireRequest, payload: JSONValue, stopPayload: JSONValue)
        -> MachineSubscription
    {
        client.acquireSubscription(start: start, stop: stop, payload: payload, stopPayload: stopPayload, for: self)
    }

    public func acquireAttachment(_ area: AttachmentArea, id: String) -> MachineAttachment {
        client.acquireAttachment(area, id: id)
    }

    public func subscribe(_ event: WireEvent, handler: @escaping @MainActor @Sendable (JSONValue) -> Void) -> () -> Void
    {
        client.subscribe(event, handler: handler)
    }

    public func subscribeRejected(_ event: WireEvent, handler: @escaping @MainActor @Sendable (JSONValue) -> Void)
        -> () -> Void
    {
        client.subscribeRejected(event, handler: handler)
    }

    public func subscribeLiveFrames(_ handler: @escaping @MainActor @Sendable (LiveFrame) -> Void) -> () -> Void {
        client.subscribeLiveFrames(handler)
    }

    public func observeConnection(_ handler: @escaping @MainActor @Sendable (Bool) -> Void) -> () -> Void {
        client.observeConnection(handler)
    }
}
