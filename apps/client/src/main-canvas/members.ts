import { contentRect, isCanvasView, type MainCanvas, type MainCanvasMember, type ProjectView } from '@ruimte/contracts';
import type { Rect } from '@/canvas-model/math';
import { frameOf, shifted } from '@/main-canvas/frames';
import { loadedCanvas, type CanvasState } from '@/state/canvas';
import { useDocument } from '@/state/document';
import { useProject } from '@/state/project';
import { isElsewhere } from '@/state/view-homes';

export type CanvasContent = Parameters<typeof contentRect>[0];

/* What an editor holds, as the frame around it is measured. */
export function contentOfEditor(canvas: Pick<CanvasState, 'nodes' | 'texts' | 'lines'>): CanvasContent {
    return { nodes: Object.values(canvas.nodes), texts: Object.values(canvas.texts), lines: Object.values(canvas.lines) };
}

/* A canvas of the open project: its editor's while it has one, which is ahead of the document. Null for a canvas that is not there. */
export function contentOfCanvas(viewId: string): CanvasContent | null {
    const live = loadedCanvas(viewId);

    if (live !== null) {
        return contentOfEditor(live);
    }

    return (
        useDocument
            .getState()
            .views.filter(isCanvasView)
            .find((view) => view.id === viewId) ?? null
    );
}

/* The frame of a canvas on its main canvas. A canvas this window has no content of gets the least one. */
export function frameOfMember(member: MainCanvasMember): Rect {
    const here = useProject.getState().current?.projectId === member.projectId;

    return shifted(frameOf(here ? contentOfCanvas(member.viewId) : null), member);
}

/*
 * The frames of the canvases of the open project as they are now, for a change that is worked out in its turn: another
 * project may be on screen by then. A canvas that is not among them gets the least one.
 */
export function framesNow(): (member: MainCanvasMember) => Rect {
    const projectId = useProject.getState().current?.projectId;
    const frames = new Map(
        useDocument
            .getState()
            .views.filter(isCanvasView)
            .map(({ id }) => [id, frameOf(contentOfCanvas(id))])
    );

    return (member) => shifted((member.projectId === projectId ? frames.get(member.viewId) : undefined) ?? frameOf(null), member);
}

/* What this window draws of a member: its canvas, or a card that says why not. */
export type MemberStand = 'here' | 'elsewhere' | 'gone' | 'other-project';

export function standOf(member: MainCanvasMember, projectId: string | null, views: readonly ProjectView[]): MemberStand {
    if (member.projectId !== projectId) {
        return 'other-project';
    }

    if (!views.some((view) => isCanvasView(view) && view.id === member.viewId)) {
        return 'gone';
    }

    return isElsewhere(member.viewId) ? 'elsewhere' : 'here';
}

/* The canvases of a main canvas this window has an editor for. */
export function viewIdsHere(mainCanvas: Pick<MainCanvas, 'members'>, projectId: string | null, views: readonly ProjectView[]): string[] {
    return mainCanvas.members.filter((member) => standOf(member, projectId, views) === 'here').map((member) => member.viewId);
}
