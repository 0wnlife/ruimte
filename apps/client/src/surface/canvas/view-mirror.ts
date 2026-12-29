import { useEffect } from 'react';
import { create } from 'zustand';
import { useEndpointId } from '@/state/current-endpoint';
import { dropEndpoint, endpointKey, isOfEndpoint, patchIn } from '@/state/keys';
import { followPlaces, placeOf, projectIdIn } from '@/state/places';
import { defaultProjectStore, useProject } from '@/state/project';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { isConnectionError, readOnEveryOpen, TransportError, type Transport } from '@/transport-api/transport';
import { transportFor } from '@/transport/index';
import { connectionOf } from '@/workspace/connections';

/* What one node shows of the view it points at. `snapshot` is null until the file has been read. */
interface ViewMirror<TSnapshot> {
    snapshot: TSnapshot | null;
    /* The view this node points at is not a view of this project any more. */
    gone: boolean;
    /* The last read failed, which says nothing about whether the view still exists. */
    failed: boolean;
    loading: boolean;
}

interface MirrorState<TSnapshot> {
    /* Keyed with `mirrorKey`: a view belongs to a project on one machine, and two projects may each have one of the same id. */
    byKey: Record<string, ViewMirror<TSnapshot>>;
}

interface ViewMirrorKind<TSnapshot> {
    /*
     * Every change to what an editor of this kind shows, in every cell of a project, since the view a node mirrors
     * may stand in the cell beside it. An editor emptied on its way off screen reports nothing.
     */
    subscribeSnapshots(place: WorkspaceStores, listener: (viewId: string, snapshot: TSnapshot) => void): () => void;
    /* What the editor of this view in a project holds right now, with its unsaved edits, or null when none has it. */
    liveSnapshot(place: WorkspaceStores, viewId: string): TSnapshot | null;
    /* The code the machine refuses `open` with when the project has no such view. */
    notFound: string;
    open(link: Transport, projectId: string, viewId: string): Promise<TSnapshot>;
    /* The writes of an agent, another client or an editor on disk. */
    onChanged(link: Transport, listener: (projectId: string, viewId: string, snapshot: TSnapshot) => void): void;
}

function mirrorKey(endpointId: string, projectId: string, viewId: string): string {
    return endpointKey(endpointId, `${projectId}/${viewId}`);
}

interface ViewMirrorHook<TSnapshot> {
    (viewId: string | null): ViewMirror<TSnapshot> | null;
}

/*
 * What a node that points at a view shows: read once and kept up to date by the daemon's watcher and
 * by the editor while that same view is open. A node is a mirror, never an editor, so nothing here
 * writes; two nodes and the view itself always show the same thing.
 */
export function createViewMirror<TSnapshot>(kind: ViewMirrorKind<TSnapshot>): ViewMirrorHook<TSnapshot> {
    const useMirrors = create<MirrorState<TSnapshot>>(() => ({ byKey: {} }));
    const empty: ViewMirror<TSnapshot> = { snapshot: null, gone: false, failed: false, loading: false };

    const put = (key: string, patch: Partial<ViewMirror<TSnapshot>>): void => {
        useMirrors.setState((state) => ({ byKey: patchIn(state.byKey, key, empty, patch) }));
    };

    /* How many nodes show a view, by its key. */
    const watchers = new Map<string, { count: number; projectId: string; viewId: string }>();
    const refresh = (key: string, snapshot: TSnapshot): void => {
        if (watchers.has(key)) {
            put(key, { snapshot, gone: false, failed: false, loading: false });
        }
    };
    /* The socket each machine's change listener sits on; a socket that was replaced needs a new one. */
    const wired = new Map<string, Transport>();
    let wiredStores = false;

    const wireStores = (): void => {
        if (wiredStores) {
            return;
        }
        wiredStores = true;
        followPlaces((place) =>
            kind.subscribeSnapshots(place, (viewId, snapshot) => {
                const projectId = projectIdIn(place);
                const { currentEndpointId } = place.project.getState();
                if (projectId !== null && currentEndpointId !== null) {
                    refresh(mirrorKey(currentEndpointId, projectId, viewId), snapshot);
                }
            })
        );
        defaultProjectStore.subscribe((state, previous) => {
            // The window's other project has other views; whatever was mirrored belongs to the one that left.
            if (state.current?.projectId !== previous.current?.projectId) {
                const endpointId = previous.currentEndpointId ?? '';
                useMirrors.setState((mirrors) => ({ byKey: dropEndpoint(mirrors.byKey, endpointId) }));
            }
        });
    };

    const wireEndpoint = (endpointId: string): void => {
        const link = transportFor(endpointId);
        if (!link || wired.get(endpointId) === link) {
            return;
        }
        wired.set(endpointId, link);
        kind.onChanged(link, (projectId, viewId, snapshot) => refresh(mirrorKey(endpointId, projectId, viewId), snapshot));
        readOnEveryOpen(link, () => {
            if ([...watchers.keys()].some((key) => isOfEndpoint(key, endpointId))) {
                reload(endpointId);
            }
        });
    };

    const load = (endpointId: string, projectId: string, viewId: string): void => {
        const link = transportFor(endpointId);
        if (!link) {
            return;
        }
        const key = mirrorKey(endpointId, projectId, viewId);
        const place = placeOf(projectId, endpointId);
        // A view already open in a cell is in that editor, with the edits it has not saved yet.
        const editor = place === null ? null : kind.liveSnapshot(place, viewId);
        if (editor !== null) {
            put(key, { snapshot: editor, gone: false, failed: false, loading: false });
            return;
        }
        put(key, { loading: true });
        void kind
            .open(link, projectId, viewId)
            .then((snapshot) => put(key, { snapshot, gone: false, failed: false, loading: false }))
            .catch((error: unknown) => {
                // Still loading then, since the link reads again once it is back.
                if (isConnectionError(error)) {
                    return;
                }

                if (error instanceof TransportError && error.code === kind.notFound) {
                    put(key, { snapshot: null, gone: true, failed: false, loading: false });
                } else {
                    put(key, { failed: true, loading: false });
                }
            });
    };

    const reload = (endpointId: string): void => {
        const projects = new Set([...watchers].flatMap(([key, { projectId }]) => (isOfEndpoint(key, endpointId) ? [projectId] : [])));

        for (const projectId of projects) {
            void reloadProject(endpointId, projectId);
        }
    };

    /* A machine that restarted has a project open only once its own client opened it there again, each at a moment of its own. */
    const reloadProject = async (endpointId: string, projectId: string): Promise<void> => {
        const place = placeOf(projectId, endpointId);
        await (place === null ? null : connectionOf(place))?.projects.whenOpen();

        for (const [key, watcher] of watchers) {
            if (isOfEndpoint(key, endpointId) && watcher.projectId === projectId) {
                load(endpointId, projectId, watcher.viewId);
            }
        }
    };

    /* What one node shows, kept while the node is on screen. Nothing is closed: the editor owns that. */
    return (viewId) => {
        const endpointId = useEndpointId();
        const projectId = useProject((state) => state.current?.projectId ?? null);
        const key = viewId && projectId !== null ? mirrorKey(endpointId, projectId, viewId) : null;

        useEffect(() => {
            if (!viewId || projectId === null || !key) {
                return;
            }
            wireStores();
            wireEndpoint(endpointId);
            const others = watchers.get(key)?.count ?? 0;
            watchers.set(key, { count: others + 1, projectId, viewId });
            // A row nobody watched missed every change since.
            if (others === 0 || !useMirrors.getState().byKey[key]) {
                load(endpointId, projectId, viewId);
            }
            return () => {
                const left = (watchers.get(key)?.count ?? 1) - 1;
                if (left > 0) {
                    watchers.set(key, { count: left, projectId, viewId });
                    return;
                }
                watchers.delete(key);
            };
        }, [endpointId, key, projectId, viewId]);

        return useMirrors((state) => (key ? (state.byKey[key] ?? null) : null));
    };
}
