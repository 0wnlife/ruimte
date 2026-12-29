import { createNodeAction, focusNodeAction, placeViewOnCanvasAction } from '@/action-port/person-actions';
import type { Point } from '@/canvas-model/math';
import { showInPlace } from '@/project/views';
import { defaultCanvases, liveCanvas } from '@/state/canvas';
import { canvasInReach } from '@/state/canvas-target';
import { useDocument } from '@/state/document';
import { currentProjectKey } from '@/state/project';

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
 * Puts the view `create` makes on the canvas in reach. False without one. A new view opens over the main canvas the canvas
 * stands on, so that one comes back first, and only when it was this view that took its place. `create` only makes the
 * view: what takes long goes before the call, or the person is somewhere else by the time it is placed.
 */
export async function createOnCanvas(create: () => Promise<string | null>): Promise<boolean> {
    const { plane } = useDocument.getState();
    const target = canvasInReach(useDocument.getState());
    if (target === null) {
        return false;
    }
    const looking = liveCanvas(target.id)?.viewCamera() ?? null;
    const project = currentProjectKey();
    const id = await create();
    if (id === null || currentProjectKey() !== project) {
        return true;
    }
    const now = useDocument.getState();
    if (plane?.members.includes(target.id) === true && now.plane === null && now.activeViewId === id) {
        now.showPlane(plane.id, plane.members);
        now.focusMember(target.id);
        // The canvas went back to the camera of its cell, and the view goes where the person looks on the main canvas.
        if (looking !== null) {
            defaultCanvases.peek(target.id)?.setState({ pendingCamera: { kind: 'view', view: looking } });
        }
    }
    placeViewOnCanvasAction(id, target.id);
    return true;
}
