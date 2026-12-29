import type { MainCanvas } from '@ruimte/contracts';
import { showMainCanvas, shownMainCanvas } from '@/main-canvas/shown';
import { showSidebarProject } from '@/project/sidebar-navigation';
import { currentEndpointId } from '@/state/current-endpoint';
import { useProject } from '@/state/project';

/*
 * Goes to a main canvas from anywhere on its machine. Its canvases are drawn from the project attached to them, so the
 * window opens that project first when it shows another one, and the project then opens on this main canvas.
 */
export async function openMainCanvas(mainCanvas: MainCanvas): Promise<void> {
    const current = useProject.getState().current?.projectId;

    if (mainCanvas.members.some((member) => member.projectId === current)) {
        showMainCanvas(mainCanvas.id);

        return;
    }

    const endpointId = currentEndpointId();
    const { projectId } = mainCanvas.members[0]!;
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
