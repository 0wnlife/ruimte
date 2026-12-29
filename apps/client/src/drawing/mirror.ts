import type { DrawingElement } from '@ruimte/contracts';
import { createViewMirror } from '@/surface/canvas/view-mirror';

/* What a drawing node shows: the elements of a drawing view, and null until they have been read. */
export const useDrawingMirror = createViewMirror<DrawingElement[]>({
    subscribeSnapshots: ({ drawings }, listener) =>
        drawings.subscribe((viewId, state, previous) => {
            // An editor that is emptied on its way off screen is not the drawing becoming empty.
            if (state.elements !== previous.elements && state.viewId === viewId) {
                listener(viewId, state.elements);
            }
        }),
    liveSnapshot: ({ drawings }, viewId) => {
        const editor = drawings.peek(viewId)?.getState();
        return editor?.viewId === viewId ? editor.elements : null;
    },
    notFound: 'drawing-not-found',
    open: (link, projectId, viewId) => link.request('drawing.open', { projectId, viewId }).then(({ document }) => document.elements),
    onChanged: (link, listener) => link.on('drawing.changed', ({ projectId, viewId, document }) => listener(projectId, viewId, document.elements))
});
