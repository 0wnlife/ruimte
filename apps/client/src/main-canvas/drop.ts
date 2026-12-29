import type { MainCanvas } from '@ruimte/contracts';
import { useDocument } from '@/state/document';
import { isMember } from '@/state/main-canvases';
import { useProject } from '@/state/project';
import { draggingWholeCell } from '@/surface/view-drag';

/* The canvas a drag of this view would put on the main canvas; null for a drag it cannot take. */
export function canvasJoining(mainCanvas: MainCanvas, viewId: string | null): string | null {
    const projectId = useProject.getState().current?.projectId;
    const view = useDocument.getState().views.find((candidate) => candidate.id === viewId);

    if (
        projectId === undefined ||
        view?.kind !== 'canvas' ||
        draggingWholeCell() ||
        mainCanvas.members.some((member) => isMember(member, projectId, view.id))
    ) {
        return null;
    }

    return view.id;
}
