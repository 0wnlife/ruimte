import i18next from 'i18next';
import { keepPlanes, planeOf } from '@/main-canvas/camera';
import { addsToMainCanvas, openGroundOnScreen, showMainCanvasOf } from '@/main-canvas/ground';
import { viewIdsHere } from '@/main-canvas/members';
import { keepSaves } from '@/main-canvas/saves';
import { showMainCanvas, shownMainCanvas } from '@/main-canvas/shown';
import { openInWindow } from '@/main-canvas/takeover';
import { showView } from '@/project/views';
import { defaultDocumentStore } from '@/state/document';
import { provideOpenElsewhere } from '@/state/files';
import { bringToFront, guestStores } from '@/state/front';
import { provideGround } from '@/state/ground';
import { endpointKey } from '@/state/keys';
import { useMainCanvases } from '@/state/main-canvases';
import { followPlaces, isWindowPlace, placesOnPage, projectIdIn } from '@/state/places';
import { defaultProjectStore } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { subscribeViewHomes } from '@/state/view-homes';
import { auxWindowId } from '@/state/window-target';
import { defaultWorkspaceStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { fireAndForget } from '@/transport-api/transport';

const REMEMBER_MS = 400;

/* A main canvas that ended leaves no camera behind and a machine that is gone no history. The one on screen stays until the grid took its place. */
function letGo(): void {
    const { byEndpoint } = useMainCanvases.getState();
    const { plane } = defaultDocumentStore.getState();
    const ids = Object.values(byEndpoint).flatMap((mainCanvases) => mainCanvases.map(({ id }) => id));

    keepPlanes(new Set(plane === null ? ids : [...ids, plane.id]));
    keepSaves(new Set(Object.keys(byEndpoint)));
}

/* The canvas that got the focus takes it from every canvas of another project, and its project comes to the front. */
function takeFocus(stores: WorkspaceStores): void {
    for (const place of placesOnPage()) {
        if (place !== stores) {
            place.document.getState().focusMember(null);
        }
    }

    bringToFront(stores === defaultWorkspaceStores ? null : stores);
}

/*
 * Holds the main canvas on screen against the list of the machine: a canvas that joined, left or went to another window
 * does so here, and a main canvas that ended makes way for the grid. A project opens on the main canvas it had open.
 * Every project with a canvas on it has the main canvas in its own document, with its own canvases as the members.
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
    /* The guest that left the main canvas to show something else, which the window then opens. */
    const leaving = new Map<WorkspaceStores, ReturnType<typeof setTimeout> | null>();

    const project = (): { endpointId: string; projectId: string } | null => {
        const { current, currentEndpointId } = defaultProjectStore.getState();

        return current === null || currentEndpointId === null ? null : { endpointId: currentEndpointId, projectId: current.projectId };
    };

    const remember = (): void => {
        timer = null;
        const open = project();

        if (open === null || settled !== endpointKey(open.endpointId, open.projectId)) {
            return;
        }

        const stored = shownMainCanvas(open.endpointId, open.projectId);
        const { plane } = defaultDocumentStore.getState();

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
        const document = defaultDocumentStore.getState();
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
                document.showPlane(id, viewIdsHere(mainCanvas, defaultWorkspaceStores));
            }
        }

        const id = defaultDocumentStore.getState().plane?.id ?? null;
        const shown = mainCanvases.find((candidate) => candidate.id === id);

        if (shown === undefined) {
            // The grid is of the window's own project.
            bringToFront(null);
        } else {
            for (const guest of guestStores()) {
                if (!leaving.has(guest) && !guest.document.getState().loading) {
                    guest.document.getState().showPlane(shown.id, viewIdsHere(shown, guest));
                }
            }
        }

        watchCamera(id);
    };

    const openFrom = (guest: WorkspaceStores, show: () => void, viewId: string | null): void => {
        const name = guest.project.getState().current?.name ?? '';
        leaving.set(guest, null);
        void fireAndForget(
            'project.switch',
            openInWindow(guest, show, viewId)
                .then((outcome) => {
                    // The other window comes to the front with a view, and nothing can hand it a file.
                    if (outcome === 'elsewhere' && viewId === null) {
                        useToasts.getState().show({ kind: 'error', title: i18next.t('project:openElsewhere', { project: name }) });
                    }
                })
                .finally(() => {
                    leaving.delete(guest);
                    follow();
                })
        );
    };

    const openElsewhere = (place: WorkspaceStores, open: () => void): boolean => {
        // A guest the window has gone to since is its own project by now.
        if (isWindowPlace(place) || projectIdIn(place) === projectIdIn(defaultWorkspaceStores)) {
            return false;
        }

        openFrom(place, open, null);

        return true;
    };

    /* After what made the guest leave is done, since a view that is put on a canvas opens for a moment too. */
    const takeOver = (guest: WorkspaceStores): void => {
        if (defaultDocumentStore.getState().plane === null || !guestStores().includes(guest) || guest.document.getState().plane !== null) {
            leaving.delete(guest);

            return;
        }

        const { activeViewId } = guest.document.getState();
        openFrom(guest, () => activeViewId !== null && showView(activeViewId, {}, defaultWorkspaceStores), activeViewId);
    };

    const watchPlace = (stores: WorkspaceStores): (() => void) =>
        stores.document.subscribe((state, before) => {
            const focused = state.plane?.focused ?? null;

            if (focused !== null && focused !== (before.plane?.focused ?? null)) {
                takeFocus(stores);
            }

            // The canvas a person worked in went from the main canvas, so nobody works in its project any more.
            if (focused === null && state.plane !== null && before.plane?.focused != null && !state.plane.members.includes(before.plane.focused)) {
                bringToFront(null);
            }

            if (stores !== defaultWorkspaceStores && before.plane !== null && state.plane === null && defaultDocumentStore.getState().plane !== null) {
                clearTimeout(leaving.get(stores) ?? undefined);
                leaving.set(
                    stores,
                    setTimeout(() => takeOver(stores), 0)
                );
            }

            if (state.plane !== before.plane || state.views !== before.views || state.loading !== before.loading) {
                follow();
            }
        });

    follow();
    provideOpenElsewhere(openElsewhere);
    provideGround({ takes: addsToMainCanvas, open: openGroundOnScreen, show: showMainCanvasOf });

    const offs = [
        () => provideOpenElsewhere(null),
        () => provideGround(null),
        useMainCanvases.subscribe(() => {
            follow();
            letGo();
        }),
        defaultProjectStore.subscribe((state, before) => {
            if (state.current?.projectId !== before.current?.projectId || state.currentEndpointId !== before.currentEndpointId) {
                follow();
            }
        }),
        followPlaces(watchPlace, follow),
        subscribeViewHomes(follow)
    ];

    return () => {
        for (const off of offs) {
            off();
        }

        for (const waiting of leaving.values()) {
            clearTimeout(waiting ?? undefined);
        }

        offCamera?.();

        if (timer !== null) {
            clearTimeout(timer);
            remember();
        }
    };
}
