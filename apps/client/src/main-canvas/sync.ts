import { keepPlanes, planeOf } from '@/main-canvas/camera';
import { viewIdsHere } from '@/main-canvas/members';
import { keepSaves } from '@/main-canvas/saves';
import { showMainCanvas, shownMainCanvas } from '@/main-canvas/shown';
import { useDocument } from '@/state/document';
import { endpointKey } from '@/state/keys';
import { useMainCanvases } from '@/state/main-canvases';
import { useProject } from '@/state/project';
import { subscribeViewHomes } from '@/state/view-homes';
import { auxWindowId } from '@/state/window-target';

const REMEMBER_MS = 400;

/* A main canvas that ended leaves no camera behind and a machine that is gone no history. The one on screen stays until the grid took its place. */
function letGo(): void {
    const { byEndpoint } = useMainCanvases.getState();
    const { plane } = useDocument.getState();
    const ids = Object.values(byEndpoint).flatMap((mainCanvases) => mainCanvases.map(({ id }) => id));

    keepPlanes(new Set(plane === null ? ids : [...ids, plane.id]));
    keepSaves(new Set(Object.keys(byEndpoint)));
}

/*
 * Holds the main canvas on screen against the list of the machine: a canvas that joined, left or went to another window
 * does so here, and a main canvas that ended makes way for the grid. A project opens on the main canvas it had open.
 */
export function startMainCanvas(): () => void {
    // An auxiliary window is a grid of some views and nothing else.
    if (auxWindowId() !== null) {
        return () => undefined;
    }

    /* The project whose main canvas was looked for. Until the machine answered there is nothing to say about what is open. */
    let settled: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let offCamera: (() => void) | null = null;
    let watched: string | null = null;

    const project = (): { endpointId: string; projectId: string } | null => {
        const { current, currentEndpointId } = useProject.getState();

        return current === null || currentEndpointId === null ? null : { endpointId: currentEndpointId, projectId: current.projectId };
    };

    const remember = (): void => {
        timer = null;
        const open = project();

        if (open === null || settled !== endpointKey(open.endpointId, open.projectId)) {
            return;
        }

        const stored = shownMainCanvas(open.endpointId, open.projectId);
        const { plane } = useDocument.getState();

        if (plane === null) {
            stored.remove();
        } else {
            stored.write({ id: plane.id, camera: planeOf(plane.id).getState().viewCamera() });
        }
    };

    const rememberSoon = (): void => {
        timer ??= setTimeout(remember, REMEMBER_MS);
    };

    const watchCamera = (id: string | null): void => {
        if (id === watched) {
            return;
        }

        watched = id;
        offCamera?.();
        offCamera = id === null ? null : planeOf(id).subscribe((state, before) => state.camera !== before.camera && rememberSoon());
        rememberSoon();
    };

    const follow = (): void => {
        const open = project();
        const document = useDocument.getState();
        const mainCanvases = open === null ? undefined : useMainCanvases.getState().byEndpoint[open.endpointId];

        if (open === null || document.loading || mainCanvases === undefined) {
            return;
        }

        const key = endpointKey(open.endpointId, open.projectId);

        if (settled !== key) {
            settled = key;
            const stored = shownMainCanvas(open.endpointId, open.projectId).read();

            if (document.plane === null && stored !== null) {
                showMainCanvas(stored.id);
            }
        } else if (document.plane !== null) {
            const { id } = document.plane;
            const mainCanvas = mainCanvases.find((candidate) => candidate.id === id);

            if (mainCanvas === undefined) {
                document.leavePlane();
            } else {
                document.showPlane(id, viewIdsHere(mainCanvas, open.projectId, document.views));
            }
        }

        watchCamera(useDocument.getState().plane?.id ?? null);
    };

    follow();

    const offs = [
        useMainCanvases.subscribe(() => {
            follow();
            letGo();
        }),
        useProject.subscribe((state, before) => {
            if (state.current?.projectId !== before.current?.projectId || state.currentEndpointId !== before.currentEndpointId) {
                follow();
            }
        }),
        useDocument.subscribe((state, before) => {
            if (state.plane !== before.plane || state.views !== before.views || state.loading !== before.loading) {
                follow();
            }
        }),
        subscribeViewHomes(follow)
    ];

    return () => {
        for (const off of offs) {
            off();
        }

        offCamera?.();

        if (timer !== null) {
            clearTimeout(timer);
            remember();
        }
    };
}
