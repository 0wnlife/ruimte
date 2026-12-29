import { createNodeAction, focusNodeAction, placeViewOnCanvasAction } from '@/action-port/person-actions';
import type { Point } from '@/canvas-model/math';
import { showInPlace } from '@/project/views';
import { canvasInReach } from '@/state/canvas-target';
import { openGround } from '@/state/ground';
import { placeInFront, projectIdIn, stillHolds } from '@/state/places';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { spotsOfFiles } from '@/surface/canvas/finder-drop';

/*
 * A file as a node on the canvas. The path may be absolute on the daemon's machine or already stored.
 * `at` is the node's middle in world units; without it the node lands near the middle of the view and
 * the camera travels to it. `onto` is the canvas it goes on, else the one in reach.
 */
export async function showFileOnCanvas(path: string, place: WorkspaceStores, { at, onto }: { at?: Point; onto?: string } = {}): Promise<string | null> {
    const canvasViewId = onto ?? canvasInReach(place.document.getState())?.id;
    if (canvasViewId === undefined) {
        return null;
    }
    showInPlace(canvasViewId, place);
    const id = await createNodeAction('file', { viewId: canvasViewId, path, ...(at === undefined ? {} : { at }) }, place);
    if (id !== null && at === undefined) {
        focusNodeAction(canvasViewId, id, place);
    }
    return id;
}

/* Files as nodes on the main canvas on screen itself, the first at `at` or in free space, the others beside it. */
export async function showFilesOnGround(paths: readonly string[], at: Point | null): Promise<void> {
    const ground = paths.length === 0 ? null : await openGround();
    if (ground === null) {
        return;
    }
    const spots = at === null ? [] : spotsOfFiles(at, paths.length);
    for (const [index, path] of paths.entries()) {
        await showFileOnCanvas(path, ground.stores, { at: spots[index], onto: ground.viewId });
    }
}

/*
 * Puts the view `create` makes on the canvas in reach. False without one. A new view opens over the main canvas the canvas
 * stands on, so that one comes back first, and only when it was this view that took its place. `create` only makes the
 * view: what takes long goes before the call, or the person is somewhere else by the time it is placed.
 */
export async function createOnCanvas(create: (place: WorkspaceStores) => Promise<string | null>): Promise<boolean> {
    const place = placeInFront();
    const { plane } = place.document.getState();
    const target = canvasInReach(place.document.getState());
    if (target === null) {
        return false;
    }
    const looking = place.canvases.peek(target.id)?.getState().viewCamera() ?? null;
    const projectId = projectIdIn(place);
    const id = await create(place);
    if (id === null || !stillHolds(place, projectId)) {
        return true;
    }
    const now = place.document.getState();
    if (plane?.members.includes(target.id) === true && now.plane === null && now.activeViewId === id) {
        now.showPlane(plane.id, plane.members);
        now.focusMember(target.id);
        // The canvas went back to the camera of its cell, and the view goes where the person looks on the main canvas.
        if (looking !== null) {
            place.canvases.peek(target.id)?.setState({ pendingCamera: { kind: 'view', view: looking } });
        }
    }
    placeViewOnCanvasAction(id, target.id, place);
    return true;
}
