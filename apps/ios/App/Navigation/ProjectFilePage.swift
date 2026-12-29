import RuimtePulsar
import SwiftUI

/// A file Search found, shown in its project, so it can be mentioned in one of the project's chats or opened as one
/// of its views.
struct ProjectFilePage: View {
    let target: ProjectFileTarget
    let openView: (MobileWorkspace, String) -> Void
    @State private var workspace: MobileWorkspace?

    init(runtime: AppRuntime, target: ProjectFileTarget, openView: @escaping (MobileWorkspace, String) -> Void) {
        self.target = target
        self.openView = openView
        _workspace = State(
            initialValue: runtime.session(machineID: target.machineID).map {
                MobileWorkspace(session: $0, projectID: target.projectID)
            })
    }

    var body: some View {
        Group {
            if let workspace, workspace.ready {
                FileContentPage(
                    client: workspace.client, path: target.path,
                    project: FilesProject(workspace: workspace, openView: { openView(workspace, $0) }))
            } else if let workspace {
                // A machine reads a file inside an environment only for a client that has its project open.
                WorkspaceOpeningStatus(
                    workspace: workspace, failure: String(localized: "Could not open project"),
                    opening: String(localized: "Opening project"))
            } else {
                ContentUnavailableView.machineUnavailable
            }
        }
        .modifier(MobilePageSurface())
        .task { workspace?.start() }
    }
}
