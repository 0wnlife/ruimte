import { isRecentProject, type MainCanvas } from '@ruimte/contracts';
import { showMainCanvas, shownMainCanvas } from '@/main-canvas/shown';
import { showSidebarProject } from '@/project/sidebar-navigation';
import { defaultDocumentStore } from '@/state/document';
import { defaultProjectStore } from '@/state/project';
import { useProjectList } from '@/state/project-list';

/* The project the window opens to show a main canvas: one that is in use, so a closed one stays closed until a person opens it. */
function projectFor(mainCanvas: MainCanvas, endpointId: string): string {
    const { projects } = useProjectList.getState();
    const inUse = mainCanvas.members.find((member) =>
        projects.some(
            ({ endpointId: machine, summary }) =>
                machine === endpointId && summary.projectId === member.projectId && summary.available && !isRecentProject(summary)
        )
    );

    return (inUse ?? mainCanvas.members[0]!).projectId;
}

/*
 * Goes to a main canvas, also from another machine. A window always has a project of its own, so one that shows a project
 * with no canvas on it opens one that has, which then opens on this main canvas.
 */
export async function openMainCanvas(mainCanvas: MainCanvas, endpointId: string): Promise<void> {
    const { current, currentEndpointId } = defaultProjectStore.getState();

    if (defaultDocumentStore.getState().plane?.id === mainCanvas.id) {
        return;
    }

    if (currentEndpointId === endpointId && mainCanvas.members.some((member) => member.projectId === current?.projectId)) {
        showMainCanvas(mainCanvas.id);

        return;
    }

    const projectId = projectFor(mainCanvas, endpointId);
    const stored = shownMainCanvas(endpointId, projectId);
    const before = stored.read();
    stored.write(before?.id === mainCanvas.id ? before : { id: mainCanvas.id, camera: null });

    // The project may be in another window, and it keeps what it has open there. A later pick of another main canvas stays.
    if (!(await showSidebarProject(endpointId, projectId)) && stored.read()?.id === mainCanvas.id) {
        if (before === null) {
            stored.remove();
        } else {
            stored.write(before);
        }
    }
}
