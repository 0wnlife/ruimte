import { isShownCanvasView, type MainCanvas, type ProjectView } from '@ruimte/contracts';
import { isMember, mainCanvasHolding } from '@/state/main-canvases';
import { isElsewhere } from '@/state/view-homes';
import { nameOf } from '@/views/active-view';

/* What a canvas can be combined with: the canvases that stand by themselves, and the main canvases it is not on. */
export interface CombineTargets {
    canvases: { id: string; name: string }[];
    mainCanvases: MainCanvas[];
}

/* Whether a main canvas takes canvases of this project. The window draws the canvases of one project, so the others on it have to be of that project too. */
export function takesCanvasesOf(mainCanvas: Pick<MainCanvas, 'members'>, projectId: string): boolean {
    return mainCanvas.members.every((member) => member.projectId === projectId);
}

export function canJoin(mainCanvas: Pick<MainCanvas, 'members'>, projectId: string, viewId: string): boolean {
    return takesCanvasesOf(mainCanvas, projectId) && !mainCanvas.members.some((member) => isMember(member, projectId, viewId));
}

export function combineTargetsOf(viewId: string, projectId: string | null, views: readonly ProjectView[], mainCanvases: readonly MainCanvas[]): CombineTargets {
    if (projectId === null || isElsewhere(viewId)) {
        return { canvases: [], mainCanvases: [] };
    }

    return {
        canvases: views
            .filter(
                (view) => isShownCanvasView(view) && view.id !== viewId && !isElsewhere(view.id) && mainCanvasHolding(mainCanvases, projectId, view.id) === null
            )
            .map((view) => ({ id: view.id, name: nameOf(view) })),
        mainCanvases: mainCanvases.filter((mainCanvas) => canJoin(mainCanvas, projectId, viewId))
    };
}
