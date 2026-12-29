import { createNodeAction, focusNodeAction, placeViewOnCanvasAction } from '@/action-port/person-actions';
import type { Point } from '@/canvas-model/math';
import { showInPlace } from '@/project/views';
import { canvasInReach } from '@/state/canvas-target';
import { useDocument } from '@/state/document';

/*
 * A file as a node on the canvas. The path may be absolute on the daemon's machine or already stored.
 * `at` is the node's middle in world units; without it the node lands near the middle of the view and
 * the camera travels to it. `onto` is the canvas it goes on, else the one in reach.
 */
export async function showFileOnCanvas(path: string, at?: Point, onto?: string): Promise<string | null> {
    const canvasViewId = onto ?? canvasInReach(useDocument.getState())?.id;
    if (canvasViewId === undefined) {
        return null;
    }
    showInPlace(canvasViewId);
    const id = await createNodeAction('file', { viewId: canvasViewId, path, ...(at === undefined ? {} : { at }) });
    if (id !== null && at === undefined) {
        focusNodeAction(canvasViewId, id);
    }
    return id;
}

/*
 * Puts the view `create` makes on the canvas in reach. False without one. The canvas is chosen first and the main canvas
 * it stands on comes back after, since a new view opens over both.
 */
export async function createOnCanvas(create: () => Promise<string | null>): Promise<boolean> {
    const { plane } = useDocument.getState();
    const target = canvasInReach(useDocument.getState());
    if (target === null) {
        return false;
    }
    const id = await create();
    if (id !== null) {
        placeViewOnCanvasAction(id, target.id);
        if (plane?.members.includes(target.id) === true) {
            useDocument.getState().showPlane(plane.id, plane.members);
            useDocument.getState().focusMember(target.id);
        }
    }
    return true;
}
