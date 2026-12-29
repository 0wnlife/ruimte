import type { MainCanvasGround } from '@ruimte/contracts';
import { focusedPlane } from '@/main-canvas/camera';
import { openMainCanvas } from '@/main-canvas/open';
import { savesOf } from '@/main-canvas/saves';
import { currentEndpointId } from '@/state/current-endpoint';
import { defaultDocumentStore } from '@/state/document';
import type { GroundRef, OpenGround } from '@/state/ground';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';
import { followPlaces, placeOf } from '@/state/places';
import { machineAnswers } from '@/transport/features';
import { pool } from '@/transport/index';
import { useGuests } from '@/workspace/guests';
import { windowWorkspace } from '@/workspace/window';

/*
 * What a person puts on a main canvas itself stands on its ground: a canvas of the machine's Chats project, made with the
 * first of them, open here beside the canvases and drawn without a frame. So its nodes are drawn, saved and undone as on any
 * other canvas.
 */

function groundOf(endpointId: string, id: string): MainCanvasGround | null {
    return mainCanvasesOf(useMainCanvases.getState(), endpointId).find((mainCanvas) => mainCanvas.id === id)?.ground ?? null;
}

function shownGround(endpointId: string, id: string): OpenGround | null {
    const ground = groundOf(endpointId, id);
    const stores = ground === null ? null : placeOf(ground.projectId, endpointId);

    return ground !== null && stores?.document.getState().plane?.members.includes(ground.viewId) === true ? { stores, viewId: ground.viewId } : null;
}

/* `gone` once the person left the main canvas, and when its project does not open, which a card there says. */
function standingOf(endpointId: string, id: string): OpenGround | 'opening' | 'gone' {
    const ground = groundOf(endpointId, id);

    if (ground === null || defaultDocumentStore.getState().plane?.id !== id || useGuests.getState().byProject[ground.projectId]?.kind === 'failed') {
        return 'gone';
    }

    return shownGround(endpointId, id) ?? 'opening';
}

async function whenOpen(endpointId: string, id: string): Promise<OpenGround | null> {
    const now = standingOf(endpointId, id);

    if (now !== 'opening') {
        return now === 'gone' ? null : now;
    }

    return new Promise((resolve) => {
        const look = (): void => {
            const standing = standingOf(endpointId, id);

            if (standing === 'opening') {
                return;
            }

            for (const off of offs) {
                off();
            }

            resolve(standing === 'gone' ? null : standing);
        };

        const offs = [useMainCanvases.subscribe(look), useGuests.subscribe(look), followPlaces(({ document }) => document.subscribe(look), look)];
    });
}

/* Whether something a person adds now goes on the main canvas itself: it is on screen, no canvas on it has the focus and its machine keeps such nodes. */
export function addsToMainCanvas(): boolean {
    return focusedPlane() !== null && machineAnswers(pool.statusOf(currentEndpointId()), 'canvas.makeGround');
}

/*
 * The ground of the main canvas on screen, with the focus, for something a person puts on it. Null when the machine did not
 * make one, and once the person left the main canvas.
 */
export async function openGroundOnScreen(): Promise<OpenGround | null> {
    const connection = windowWorkspace()?.connection;
    const id = defaultDocumentStore.getState().plane?.id;

    if (connection === undefined || id === undefined) {
        return null;
    }

    const { endpointId, transport } = connection;
    const ground = shownGround(endpointId, id) ?? ((await savesOf(endpointId, transport).makeGround(id)) ? await whenOpen(endpointId, id) : null);

    return ground !== null && ground.stores.document.getState().focusMember(ground.viewId) ? ground : null;
}

/* Goes to the main canvas whose own nodes this view holds, with the focus on them. Null when the view is no ground. */
export function showMainCanvasOf({ endpointId, projectId, viewId }: GroundRef): Promise<OpenGround | null> | null {
    const mainCanvas = mainCanvasesOf(useMainCanvases.getState(), endpointId).find(({ ground }) => ground?.projectId === projectId && ground.viewId === viewId);

    if (mainCanvas === undefined) {
        return null;
    }

    return openMainCanvas(mainCanvas, endpointId)
        .then(() => whenOpen(endpointId, mainCanvas.id))
        .then((ground) => (ground !== null && ground.stores.document.getState().focusMember(ground.viewId) ? ground : null));
}
