import i18next from 'i18next';
import type { StoreApi } from 'zustand';
import type { DocumentState } from '@/state/document';
import { useToasts } from '@/state/toasts';
import { keyOf } from '@/surface/shortcut-overrides';

type DocumentStore = Pick<StoreApi<DocumentState>, 'getState' | 'subscribe'>;

/* A number per document, since two projects on one page may each have a view under the same id. */
const watched = new WeakMap<DocumentStore, number>();
let documents = 0;

function toastOf(document: DocumentStore, viewId: string): string {
    return `deleted-view-${watched.get(document)}-${viewId}`;
}

/* A trashed view that goes another way (put back, purged on leaving, deleted by another writer) takes its toast along. */
function watchTrash(document: DocumentStore): void {
    if (watched.has(document)) {
        return;
    }
    documents += 1;
    watched.set(document, documents);
    document.subscribe((state, before) => {
        if (state.trashed === before.trashed) {
            return;
        }
        for (const entry of before.trashed) {
            if (!state.trashed.some((kept) => kept.view.id === entry.view.id)) {
                useToasts.getState().dismiss(toastOf(document, entry.view.id));
            }
        }
    });
}

/*
 * Says that a view a person deleted is gone, with the way back. What runs on it keeps running until
 * the toast goes, by running out or by being dismissed, and only then does the file lose the view.
 * `document` is the store of the view's own project, never `useDocument`, which is another project's by the time of an Undo.
 */
export function offerViewUndo(document: DocumentStore, viewId: string, name: string): void {
    watchTrash(document);
    useToasts.getState().show({
        id: toastOf(document, viewId),
        kind: 'deleted',
        title: i18next.t('shell:toasts.deletedView', { name }),
        action: {
            label: i18next.t('common:action.undo'),
            shortcut: keyOf('undo'),
            run: () => {
                document.getState().restoreView(viewId);
            }
        },
        onClose: () => document.getState().purgeTrash(viewId)
    });
}

export function undoLatestDeletion(document: DocumentStore): boolean {
    const latest = document.getState().trashed.at(-1);
    return latest !== undefined && document.getState().restoreView(latest.view.id);
}
