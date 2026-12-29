import type { ViewCamera } from '@ruimte/contracts';
import { z } from 'zod';
import type { Camera } from '@/canvas-model/math';
import { hasPlane, planeOf } from '@/main-canvas/camera';
import { viewIdsHere } from '@/main-canvas/members';
import { currentEndpointId } from '@/state/current-endpoint';
import { defaultDocumentStore } from '@/state/document';
import { endpointKey } from '@/state/keys';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';
import { defaultProjectStore } from '@/state/project';
import { storedJson, type StoredValue } from '@/state/stored-json';
import { defaultWorkspaceStores } from '@/state/workspace';

const ShownSchema = z.object({
    id: z.string(),
    camera: z.object({ center: z.object({ x: z.number(), y: z.number() }), zoom: z.number() }).nullable()
});

interface Shown {
    id: string;
    camera: ViewCamera | null;
}

/* The main canvas a project had open in this browser and where a person looked, which is no part of the main canvas itself. */
export function shownMainCanvas(endpointId: string, projectId: string): StoredValue<Shown> {
    return storedJson(`ruimte.mainCanvas.${endpointKey(endpointId, projectId)}`, ShownSchema);
}

/*
 * Puts a main canvas on screen, over the grid. Without a camera it opens where this window left it, else where the
 * browser remembers, else with everything on it in view.
 */
export function showMainCanvas(id: string, camera: Camera | null = null): void {
    const endpointId = currentEndpointId();
    const projectId = defaultProjectStore.getState().current?.projectId ?? null;
    const mainCanvas = mainCanvasesOf(useMainCanvases.getState(), endpointId).find((candidate) => candidate.id === id);

    if (mainCanvas === undefined || projectId === null) {
        return;
    }

    if (camera !== null) {
        planeOf(id).getState().setCamera(camera);
    } else if (!hasPlane(id)) {
        const stored = shownMainCanvas(endpointId, projectId).read();
        const view = stored?.id === id ? stored.camera : null;
        planeOf(id).setState({ pendingCamera: view === null ? { kind: 'fit' } : { kind: 'view', view } });
    }

    defaultDocumentStore.getState().showPlane(id, viewIdsHere(mainCanvas, defaultWorkspaceStores));
}
