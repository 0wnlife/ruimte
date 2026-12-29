import { canvasFrame, contentRect, isCanvasView, isGroundView, shiftedFrame, type MainCanvas, type MainCanvasMember } from '@ruimte/contracts';
import type { Rect } from '@/canvas-model/math';
import type { CanvasRef } from '@/main-canvas/rules';
import { loadedCanvas, type CanvasState } from '@/state/canvas';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';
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
    return shiftedFrame(canvasFrame(contentOfCanvas(member)), member);
}

/* What stands on the main canvas itself, each by its own box: between two of them there may be room for a canvas. */
function boxesOf({ nodes, texts, lines }: CanvasContent): Rect[] {
    return [
        ...nodes.map(({ x, y, w, h }) => ({ x, y, w, h })),
        ...texts.flatMap((text) => contentRect({ nodes: [], texts: [text], lines: [] }) ?? []),
        ...(lines ?? []).flatMap((line) => contentRect({ nodes: [], texts: [], lines: [line] }) ?? [])
    ];
}

/*
 * The room every main canvas has taken as it is now, for a change that is worked out in its turn: another project may be on
 * screen by then. A canvas that is not on this page gets the least frame.
 */
export function roomNow(): (mainCanvas: Pick<MainCanvas, 'members' | 'ground'>) => Rect[] {
    const contents = new Map(
        [...viewsByProjectNow()].flatMap(([projectId, views]) =>
            views.filter(isCanvasView).map(({ id: viewId }) => [canvasKeyOf({ projectId, viewId }), contentOfCanvas({ projectId, viewId })] as const)
        )
    );

    return ({ members, ground }) => {
        const own = ground === undefined ? null : (contents.get(canvasKeyOf(ground)) ?? null);

        return [
            ...members.map((member) => shiftedFrame(canvasFrame(contents.get(canvasKeyOf(member)) ?? null), member)),
            ...(own === null ? [] : boxesOf(own))
        ];
    };
}

/* What a main canvas shows on this page: the frames of its canvases, and what stands on it itself. */
export function boundsOfMainCanvas({ members, ground }: Pick<MainCanvas, 'members' | 'ground'>): Rect[] {
    const content = ground === undefined ? null : contentOfCanvas(ground);
    const own = content === null ? null : contentRect(content);

    return [...members.map(frameOfMember), ...(own === null ? [] : [own])];
}

/*
 * The frames of the canvases around a canvas that holds what stands on the main canvas itself, in its own coordinates,
 * which are those of the main canvas. None around any other canvas.
 */
export function framesAround(viewId: string, stores: WorkspaceStores): Rect[] {
    const view = stores.document.getState().views.find((candidate) => candidate.id === viewId);
    const endpointId = stores.project.getState().currentEndpointId;

    if (view === undefined || !isGroundView(view) || endpointId === null) {
        return [];
    }

    const mainCanvas = mainCanvasesOf(useMainCanvases.getState(), endpointId).find(({ id }) => id === view.mainCanvas);

    return mainCanvas?.members.map(frameOfMember) ?? [];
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

/* The canvases of a main canvas a project on this page has an editor for, the one with what stands on the main canvas itself among them. */
export function viewIdsHere({ members, ground }: Pick<MainCanvas, 'members' | 'ground'>, stores: WorkspaceStores): string[] {
    const projectId = projectIdIn(stores);
    const canvases: readonly CanvasRef[] = ground === undefined ? members : [...members, ground];

    return canvases.filter((canvas) => canvas.projectId === projectId && standOf(canvas.viewId, stores) === 'here').map(({ viewId }) => viewId);
}
