import type { DiagramContent } from '@ruimte/contracts';
import { contentOf } from '@/state/diagram';
import { createViewMirror } from '@/surface/canvas/view-mirror';

/* What a diagram node shows: the graph of a diagram view, and null until it has been read. */
export const useDiagramMirror = createViewMirror<DiagramContent>({
    subscribeSnapshots: ({ diagrams }, listener) =>
        diagrams.subscribe((viewId, state, previous) => {
            // An editor that is emptied on its way off screen is not the diagram becoming empty.
            if (state.content !== previous.content && state.viewId === viewId) {
                listener(viewId, state.content);
            }
        }),
    liveSnapshot: ({ diagrams }, viewId) => {
        const editor = diagrams.peek(viewId)?.getState();
        return editor?.viewId === viewId ? editor.content : null;
    },
    notFound: 'diagram-not-found',
    open: (link, projectId, viewId) => link.request('diagram.open', { projectId, viewId }).then(({ document }) => contentOf(document)),
    onChanged: (link, listener) => link.on('diagram.changed', ({ projectId, viewId, document }) => listener(projectId, viewId, contentOf(document)))
});
