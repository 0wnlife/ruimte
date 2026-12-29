import { UNDO_MS } from '@adecore/ui';
import i18next from 'i18next';
import type { StoreApi } from 'zustand';
import { viewIdsIn } from '@/layout/split';
import { defaultDocumentStore, type DocumentState, type ShownInGrid } from '@/state/document';
import { useToasts } from '@/state/toasts';
import type { WorkspaceStores } from '@/state/workspace-stores';

/* One card per window, so a newer show replaces the one before and only its way back is on offer. */
export const SHOW_TOAST_ID = 'show-view';

/* The one button the card offers, and when pressing it would no longer do what it says. */
interface ShowOffer {
    label: 'goThere' | 'back' | 'show';
    run(): void;
    /* Asked on every change of `document`, or of the window's own project without one. */
    stale?(state: DocumentState): boolean;
    document?: StoreApi<DocumentState>;
}

let stopWatch: (() => void) | null = null;

/* What the grid shows, without the sizes: dragging a divider leaves a way back as true as it was. */
function gridOf(state: DocumentState): string {
    return `${state.plane?.id ?? ''}|${state.activeViewId}|${state.layout === null ? '' : viewIdsIn(state.layout).join(',')}`;
}

/* A way back out of a show describes the grid right after it, so moving a view by hand makes it stale. */
export function backOffer(shown: Omit<ShownInGrid, 'layout'>): ShowOffer {
    const after = gridOf(defaultDocumentStore.getState());

    return {
        label: 'back',
        run: () => defaultDocumentStore.getState().undoShowView(shown),
        stale: (state) => gridOf(state) !== after
    };
}

/* Done once the person is there by other means, and a door into nothing once the view is gone. */
export function goOffer(viewId: string): ShowOffer {
    return {
        label: 'goThere',
        run: () => defaultDocumentStore.getState().setActiveView(viewId),
        stale: (state) => state.activeViewId === viewId || !state.views.some((view) => view.id === viewId)
    };
}

/* For a view of a project that is not the window's own, which a person goes to with `show`. Done once they work on it. */
export function guestOffer(viewId: string, place: WorkspaceStores, show: () => void): ShowOffer {
    return {
        label: 'show',
        run: show,
        document: place.document,
        stale: (state) => state.plane?.focused === viewId || !state.views.some((view) => view.id === viewId)
    };
}

export function showMoveToast(title: string, offer: ShowOffer | null): void {
    stopWatch?.();
    stopWatch = null;

    if (offer === null) {
        useToasts.getState().show({ id: SHOW_TOAST_ID, kind: 'success', title });

        return;
    }

    const dismiss = (): void => useToasts.getState().dismiss(SHOW_TOAST_ID);
    const unsubscribe =
        offer.stale === undefined
            ? () => undefined
            : (offer.document ?? defaultDocumentStore).subscribe((state) => {
                  if (offer.stale?.(state)) {
                      dismiss();
                  }
              });
    const stop = (): void => {
        unsubscribe();

        if (stopWatch === stop) {
            stopWatch = null;
        }
    };

    stopWatch = stop;
    useToasts.getState().show({
        id: SHOW_TOAST_ID,
        kind: 'success',
        title,
        lifetime: UNDO_MS,
        action: {
            label: i18next.t(`shell:projectBanner.${offer.label}`),
            run: () => {
                // Off the screen before the move, so the move cannot find a stale card to take away.
                dismiss();
                offer.run();
            }
        },
        onClose: stop
    });
}
