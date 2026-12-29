import { isShownCanvasView, type MainCanvas, type ProjectSidebarResult } from '@ruimte/contracts';
import { isCanvasElsewhere } from '@/main-canvas/members';
import type { CanvasRef } from '@/main-canvas/rules';
import { isMember, mainCanvasHolding } from '@/state/main-canvases';
import type { ViewsByProject } from '@/state/places';
import { nameOf } from '@/views/active-view';

export interface NamedCanvas extends CanvasRef {
    name: string;
}

/* What a canvas can be combined with: the canvases that stand by themselves, and the main canvases it is not on. */
export interface CombineTargets {
    canvases: NamedCanvas[];
    mainCanvases: MainCanvas[];
}

/* The canvases of the projects on this page, but not those in another window. */
export function canvasesOnPage(viewsByProject: ViewsByProject): NamedCanvas[] {
    return [...viewsByProject].flatMap(([projectId, views]) =>
        views
            .filter(isShownCanvasView)
            .map((view) => ({ projectId, viewId: view.id, name: nameOf(view) }))
            .filter((canvas) => !isCanvasElsewhere(canvas))
    );
}

/* The canvases of the other projects of the machine, as it lists them for the sidebar. */
export function canvasesListed(projects: ProjectSidebarResult['projects'], onPage: ViewsByProject): NamedCanvas[] {
    return projects
        .filter(({ summary }) => summary.available && !onPage.has(summary.projectId))
        .flatMap(({ summary, views }) =>
            (views ?? []).filter((view) => view.kind === 'canvas').map((view) => ({ projectId: summary.projectId, viewId: view.id, name: view.name }))
        );
}

export function canJoin(mainCanvas: Pick<MainCanvas, 'members'>, { projectId, viewId }: CanvasRef): boolean {
    return !mainCanvas.members.some((member) => isMember(member, projectId, viewId));
}

export function combineTargetsOf(canvas: CanvasRef, canvases: readonly NamedCanvas[], mainCanvases: readonly MainCanvas[]): CombineTargets {
    if (isCanvasElsewhere(canvas)) {
        return { canvases: [], mainCanvases: [] };
    }

    return {
        canvases: canvases.filter(
            ({ projectId, viewId }) =>
                (projectId !== canvas.projectId || viewId !== canvas.viewId) && mainCanvasHolding(mainCanvases, projectId, viewId) === null
        ),
        mainCanvases: mainCanvases.filter((mainCanvas) => canJoin(mainCanvas, canvas))
    };
}
