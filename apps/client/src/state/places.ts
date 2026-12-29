import { nodeChats, type ProjectSummary, type ProjectView } from '@ruimte/contracts';
import { useContext, useRef, useSyncExternalStore } from 'react';
import type { StoreApi } from 'zustand';
import { shallow } from 'zustand/shallow';
import type { CanvasState } from '@/state/canvas';
import { shownViewIds } from '@/state/document';
import { bringToFront, frontStores, guestStores, ProjectStoresContext, subscribeGuests } from '@/state/front';
import { nodesOfViewIn } from '@/state/view-nodes';
import { defaultWorkspaceStores, storesInFront, useProjectStores } from '@/state/workspace';
import { CellViewContext, type WorkspaceStores } from '@/state/workspace-stores';

/*
 * The projects on screen in this page, for what looks over all of them: the window's own, then the guests of the main
 * canvas (`state/front.ts`). A reader that means one project asks `useDocument` and the like instead.
 */
export function placesOnPage(): readonly WorkspaceStores[] {
    return [defaultWorkspaceStores, ...guestStores()];
}

/* The project a call that names none means, as a set that stays that project's whatever comes to the front later. */
export function placeInFront(): WorkspaceStores {
    return frontStores() ?? defaultWorkspaceStores;
}

/* The same set for one a component was given, which outside a canvas follows the front. */
export function settledPlace(stores: WorkspaceStores): WorkspaceStores {
    return stores === storesInFront ? placeInFront() : stores;
}

/*
 * What a press on a component is about, asked as it happens: the project of the cell it is drawn in, and outside one the
 * project in front.
 */
export function usePressPlace(): () => WorkspaceStores {
    const stores = useProjectStores();

    return () => settledPlace(stores);
}

/* The grid, the auxiliary windows and the files a person has open are of the window's own project alone. */
export function isWindowPlace(stores: WorkspaceStores): boolean {
    return stores === defaultWorkspaceStores;
}

/* The project of the cell a component is drawn in, for a call that takes one and otherwise looks for the project itself. */
export function useCellPlace(): WorkspaceStores | undefined {
    return useContext(ProjectStoresContext) ?? undefined;
}

/* Every project on this page, as a component draws them. */
export function usePlacesOnPage(): readonly WorkspaceStores[] {
    return [defaultWorkspaceStores, ...useSyncExternalStore(subscribeGuests, guestStores)];
}

/* The project whose canvas an editor is; null for one that is no view's own, such as a canvas shown inside another view. */
export function placeOfCanvas(store: StoreApi<CanvasState>): WorkspaceStores | null {
    const { viewId } = store.getState();

    return viewId === null ? null : (placesOnPage().find((stores) => stores.canvases.peek(viewId) === store) ?? null);
}

export function projectIdIn(stores: WorkspaceStores): string | null {
    return stores.project.getState().current?.projectId ?? null;
}

/*
 * Whether a place still holds the project it had when `projectId` was read. The window's own stores stay while the
 * project in them goes, and a guest's go with it.
 */
export function stillHolds(place: WorkspaceStores, projectId: string | null): boolean {
    return placesOnPage().includes(place) && projectIdIn(place) === projectId;
}

/* The stores of a project on this page; null for one that is not open here, or is another machine's than the one given. */
export function placeOf(projectId: string, endpointId?: string): WorkspaceStores | null {
    return (
        placesOnPage().find(
            (stores) => projectIdIn(stores) === projectId && (endpointId === undefined || stores.project.getState().currentEndpointId === endpointId)
        ) ?? null
    );
}

/*
 * What a cell of this page is called. Two projects may each have a canvas `main`, so a guest's carries its project; the
 * window's own goes by the view alone, as everything that knows no other project looks it up.
 */
export function cellIdOf(viewId: string, stores: WorkspaceStores): string {
    return isWindowPlace(stores) ? viewId : `${projectIdIn(stores) ?? ''}/${viewId}`;
}

/* The cell a component is drawn in; null outside one. */
export function useCellId(): string | null {
    const viewId = useContext(CellViewContext);
    const stores = useContext(ProjectStoresContext);

    return viewId === null ? null : cellIdOf(viewId, stores ?? placeInFront());
}

/*
 * The stores of the project a node or a view is part of, for what arrives about one of them rather than from a press on it.
 * Two projects may hold the same id, so whoever is drawn in a cell uses the stores of that cell instead. The one in front
 * comes first, and is also the answer for a node no document has yet.
 */
export function placeOfNode(id: string): WorkspaceStores {
    const front = placeInFront();

    return [front, ...placesOnPage().filter((stores) => stores !== front)].find((stores) => holds(stores, id)) ?? front;
}

/* Every project on this page that has all of these nodes and views. */
export function placesHolding(ids: readonly string[]): readonly WorkspaceStores[] {
    return placesOnPage().filter((stores) => ids.every((id) => holds(stores, id)));
}

function holds(stores: WorkspaceStores, id: string): boolean {
    const nodesOf = nodesOfViewIn(stores);

    return stores.document
        .getState()
        .views.some((view) => view.id === id || nodesOf(view).some((node) => node.id === id || nodeChats(node).some((chat) => chat.id === id)));
}

export function projectOfNode(id: string): ProjectSummary | null {
    return placeOfNode(id).project.getState().current;
}

/* A view in sight, by the project it is stored in. */
export interface PlacedView {
    stores: WorkspaceStores;
    viewId: string;
    cellId: string;
}

export function viewsOnPage(): PlacedView[] {
    return placesOnPage().flatMap((stores) => shownViewIds(stores.document.getState()).map((viewId) => ({ stores, viewId, cellId: cellIdOf(viewId, stores) })));
}

/* Listens to something of every project on this page, a guest that arrives later included. `changed` fires when one came or went. */
export function followPlaces(listen: (stores: WorkspaceStores) => () => void, changed: () => void = () => undefined): () => void {
    const running = new Map<WorkspaceStores, () => void>();
    const follow = (): void => {
        const places = placesOnPage();

        for (const [stores, stop] of [...running]) {
            if (!places.includes(stores)) {
                stop();
                running.delete(stores);
            }
        }

        for (const stores of places) {
            if (!running.has(stores)) {
                running.set(stores, listen(stores));
            }
        }
    };

    follow();
    const offGuests = subscribeGuests(() => {
        follow();
        changed();
    });

    return () => {
        offGuests();

        for (const stop of running.values()) {
            stop();
        }
    };
}

/*
 * Makes a project the one in front with no canvas of the main canvas in use, for what is about the project as a whole.
 * At most one canvas on the page has the focus, and its project is in front.
 */
export function workInProject(stores: WorkspaceStores): void {
    for (const place of placesOnPage()) {
        place.document.getState().focusMember(null);
    }

    bringToFront(stores === defaultWorkspaceStores ? null : stores);
}

function followDocuments(listener: () => void): () => void {
    return followPlaces((stores) => {
        const offDocument = stores.document.subscribe((state, before) => {
            if (state.views !== before.views || state.layout !== before.layout || state.plane !== before.plane) {
                listener();
            }
        });
        const offProject = stores.project.subscribe((state, before) => {
            if (state.current?.projectId !== before.current?.projectId) {
                listener();
            }
        });

        return () => {
            offDocument();
            offProject();
        };
    }, listener);
}

let shownViews: readonly PlacedView[] = [];

function shownViewsNow(): readonly PlacedView[] {
    const next = viewsOnPage();

    if (
        next.length !== shownViews.length ||
        next.some((view, index) => view.stores !== shownViews[index]!.stores || view.cellId !== shownViews[index]!.cellId)
    ) {
        shownViews = next;
    }

    return shownViews;
}

/* The views in sight, as the same list until one of them comes or goes. */
export function useViewsOnPage(): readonly PlacedView[] {
    return useSyncExternalStore(followDocuments, shownViewsNow);
}

/* The views of every project on this page, by project. */
export type ViewsByProject = ReadonlyMap<string, readonly ProjectView[]>;

let viewsByProject: ViewsByProject = new Map();

export function viewsByProjectNow(): ViewsByProject {
    const next = new Map(
        placesOnPage().flatMap((stores) => {
            const projectId = projectIdIn(stores);

            return projectId === null ? [] : [[projectId, stores.document.getState().views] as const];
        })
    );

    if (next.size !== viewsByProject.size || [...next].some(([projectId, views]) => viewsByProject.get(projectId) !== views)) {
        viewsByProject = next;
    }

    return viewsByProject;
}

export function useViewsByProject(): ViewsByProject {
    return useSyncExternalStore(followDocuments, viewsByProjectNow);
}

function followShapes(listener: () => void): () => void {
    return followPlaces((stores) => stores.canvases.subscribeShape(listener), listener);
}

/* The canvas editors of these views that are on screen, as the same list until one of them comes or goes, so an effect can depend on it. */
export function useCanvasesOf(views: readonly PlacedView[]): readonly StoreApi<CanvasState>[] {
    const last = useRef<readonly StoreApi<CanvasState>[]>([]);

    const snapshot = (): readonly StoreApi<CanvasState>[] => {
        const next = views.flatMap(({ stores, viewId }) => stores.canvases.peek(viewId) ?? []);

        if (!shallow(last.current, next)) {
            last.current = next;
        }

        return last.current;
    };

    return useSyncExternalStore(followShapes, snapshot);
}
