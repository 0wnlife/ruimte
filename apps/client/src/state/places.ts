import { nodeChats, type ProjectSummary } from '@ruimte/contracts';
import { useContext } from 'react';
import { shownViewIds } from '@/state/document';
import { frontStores, guestStores, ProjectStoresContext, subscribeGuests } from '@/state/front';
import { nodesOfViewIn } from '@/state/view-nodes';
import { defaultWorkspaceStores } from '@/state/workspace';
import { CellViewContext, type WorkspaceStores } from '@/state/workspace-stores';

/*
 * The projects on screen in this page, for what looks over all of them: the window's own, then the guests of the main
 * canvas (`state/front.ts`). A reader that means one project asks `useDocument` and the like instead.
 */
export function placesOnPage(): readonly WorkspaceStores[] {
    return [defaultWorkspaceStores, ...guestStores()];
}

export function projectIdIn(stores: WorkspaceStores): string | null {
    return stores.project.getState().current?.projectId ?? null;
}

/* The stores of a project on this page; null for one that is not open here. */
export function placeOf(projectId: string): WorkspaceStores | null {
    return placesOnPage().find((stores) => projectIdIn(stores) === projectId) ?? null;
}

/*
 * What a cell of this page is called. Two projects may each have a canvas `main`, so a guest's carries its project; the
 * window's own goes by the view alone, as everything that knows no other project looks it up.
 */
export function cellIdOf(viewId: string, stores: WorkspaceStores | null = frontStores()): string {
    return stores === null || stores === defaultWorkspaceStores ? viewId : `${projectIdIn(stores) ?? ''}/${viewId}`;
}

/* The cell a component is drawn in; null outside one. */
export function useCellId(): string | null {
    const viewId = useContext(CellViewContext);
    const stores = useContext(ProjectStoresContext);

    return viewId === null ? null : cellIdOf(viewId, stores ?? frontStores());
}

/* The project a node or a view is part of, for what arrives about one of them rather than from a press on it. The one in front for a node no document has yet. */
export function projectOfNode(id: string): ProjectSummary | null {
    const { project } =
        placesOnPage().find((stores) => {
            const nodesOf = nodesOfViewIn(stores);

            return stores.document
                .getState()
                .views.some((view) => view.id === id || nodesOf(view).some((node) => node.id === id || nodeChats(node).some((chat) => chat.id === id)));
        }) ??
        frontStores() ??
        defaultWorkspaceStores;

    return project.getState().current;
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
