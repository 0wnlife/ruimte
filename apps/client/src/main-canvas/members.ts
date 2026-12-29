import { contentRect, isCanvasView, type MainCanvas, type MainCanvasMember } from '@ruimte/contracts';
import type { Rect } from '@/canvas-model/math';
import { frameOf, shifted } from '@/main-canvas/frames';
import type { CanvasRef } from '@/main-canvas/rules';
import { loadedCanvas, type CanvasState } from '@/state/canvas';
import { placeOf, projectIdIn, viewsByProjectNow } from '@/state/places';
import { isOwnElsewhere } from '@/state/view-homes';
import { defaultWorkspaceStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';

export type CanvasContent = Parameters<typeof contentRect>[0];

/* A canvas as one key, since a view id names a canvas only within its project. */
export function canvasKeyOf({ projectId, viewId }: CanvasRef): string {
    return `${projectId}\n${viewId}`;
}

/* What an editor holds, as the frame around it is measured. */
export function contentOfEditor(canvas: Pick<CanvasState, 'nodes' | 'texts' | 'lines'>): CanvasContent {
    return { nodes: Object.values(canvas.nodes), texts: Object.values(canvas.texts), lines: Object.values(canvas.lines) };
}

/* A canvas of a project on this page: its editor's while it has one, which is ahead of the document. Null for a canvas that is not here. */
export function contentOfCanvas({ projectId, viewId }: CanvasRef): CanvasContent | null {
    const place = placeOf(projectId);
    const live = place === null ? null : loadedCanvas(viewId, place.canvases);

    if (live !== null) {
        return contentOfEditor(live);
    }

    return (
        place?.document
            .getState()
            .views.filter(isCanvasView)
            .find((view) => view.id === viewId) ?? null
    );
}

/* The frame of a canvas on its main canvas. A canvas this window has no content of gets the least one. */
export function frameOfMember(member: MainCanvasMember): Rect {
    return shifted(frameOf(contentOfCanvas(member)), member);
}

/*
 * The frames of the canvases on this page as they are now, for a change that is worked out in its turn: another project
 * may be on screen by then. A canvas that is not among them gets the least one.
 */
export function framesNow(): (member: MainCanvasMember) => Rect {
    const frames = new Map(
        [...viewsByProjectNow()].flatMap(([projectId, views]) =>
            views.filter(isCanvasView).map(({ id: viewId }) => [canvasKeyOf({ projectId, viewId }), frameOf(contentOfCanvas({ projectId, viewId }))] as const)
        )
    );

    return (member) => shifted(frames.get(canvasKeyOf(member)) ?? frameOf(null), member);
}

/* What this window draws of a canvas whose project is open here: the canvas, or a card that says why not. */
export type MemberStand = 'here' | 'elsewhere' | 'gone';

export function standOf(viewId: string, stores: WorkspaceStores): MemberStand {
    if (!stores.document.getState().views.some((view) => isCanvasView(view) && view.id === viewId)) {
        return 'gone';
    }

    // The windows know only the views of the window's own project.
    return stores === defaultWorkspaceStores && isOwnElsewhere(viewId) ? 'elsewhere' : 'here';
}

/* Whether another window has a canvas. The windows know only the views of the window's own project. */
export function isCanvasElsewhere({ projectId, viewId }: CanvasRef): boolean {
    return placeOf(projectId) === defaultWorkspaceStores && isOwnElsewhere(viewId);
}

/* The canvases of a main canvas a project on this page has an editor for. */
export function viewIdsHere(mainCanvas: Pick<MainCanvas, 'members'>, stores: WorkspaceStores): string[] {
    const projectId = projectIdIn(stores);

    return mainCanvas.members.filter((member) => member.projectId === projectId && standOf(member.viewId, stores) === 'here').map((member) => member.viewId);
}
