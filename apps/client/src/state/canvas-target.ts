import { isCanvasView, isShownCanvasView, type ProjectCanvasView } from '@ruimte/contracts';
import type { DocumentState } from '@/state/document';
import { focusedIdOf, shownViewIds } from '@/state/document-model';

/*
 * The canvas a view goes onto when nobody names one. A canvas standing in view wins over one that is
 * off screen: the one in the focused cell, else the one up last, else the first in reading order.
 * With none on screen it is the one up last, else the first there is. The canvas that holds what stands on a main canvas
 * itself is no canvas of a project a person puts things on, so it counts only while the focus is in it.
 */
export function canvasInReach(state: Pick<DocumentState, 'views' | 'layout' | 'plane' | 'lastCanvasViewId'>): ProjectCanvasView | null {
    const focusedId = focusedIdOf(state);
    const focused = state.views.filter(isCanvasView).find((canvas) => canvas.id === focusedId);
    if (focused) {
        return focused;
    }
    const canvases = state.views.filter(isShownCanvasView);
    const byId = (id: string | null): ProjectCanvasView | undefined => canvases.find((canvas) => canvas.id === id);
    const onScreen = shownViewIds(state).flatMap((id) => byId(id) ?? []);
    const shown = onScreen.find((canvas) => canvas.id === state.lastCanvasViewId) ?? onScreen[0];
    if (shown) {
        return shown;
    }
    return byId(state.lastCanvasViewId) ?? canvases[0] ?? null;
}
